import { execFile, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { assertPathWithin, sanitizeFilename } from "./files.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MEDIA_TIMEOUT_MS = 15_000;
const DEFAULT_ACTION_TIMEOUT_MS = 10_000;

const OPEN_EXTERNAL_PS_SCRIPT =
  "Start-Process -FilePath $env:DROP_OPEN_TARGET";

const CLIPBOARD_IMAGE_PS_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; " +
  "Add-Type -AssemblyName System.Drawing; " +
  "$img = [System.Drawing.Image]::FromFile($env:DROP_CLIP_IMAGE); " +
  "try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }";

const TOAST_PS_SCRIPT =
  "try { " +
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; " +
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; " +
  "$t = [System.Security.SecurityElement]::Escape([string]$env:DROP_TOAST_TITLE); " +
  "$b = [System.Security.SecurityElement]::Escape([string]$env:DROP_TOAST_BODY); " +
  "$xmlStr = '<toast><visual><binding template=\"ToastText02\"><text id=\"1\">' + $t + '</text><text id=\"2\">' + $b + '</text></binding></visual></toast>'; " +
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; " +
  "$xml.LoadXml($xmlStr); " +
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); " +
  "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'; " +
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast) " +
  "} catch {}";

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Locates an ffmpeg/ffprobe binary in PATH or user bin (`%USERPROFILE%\bin`).
 *
 * @param {string} [name='ffmpeg']
 * @returns {string | null}
 */
export function findFfmpegBinary(name = "ffmpeg") {
  if (typeof name !== "string") {
    return null;
  }
  const clean = name.trim();
  if (!clean || /[\\/\0]/.test(clean)) {
    return null;
  }

  const isWin = process.platform === "win32";
  const exeNames = isWin
    ? clean.toLowerCase().endsWith(".exe")
      ? [clean]
      : [`${clean}.exe`, clean]
    : [clean];

  const searchDirs = [];
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir && dir.trim()) {
      searchDirs.push(dir.trim());
    }
  }
  searchDirs.push(path.join(os.homedir(), "bin"));
  if (isWin && process.env.USERPROFILE) {
    searchDirs.push(path.join(process.env.USERPROFILE, "bin"));
  }

  const seenDirs = new Set();
  for (const dir of searchDirs) {
    const resolvedDir = path.resolve(dir);
    const key = isWin ? resolvedDir.toLowerCase() : resolvedDir;
    if (seenDirs.has(key)) {
      continue;
    }
    seenDirs.add(key);

    for (const exeName of exeNames) {
      const candidate = path.join(resolvedDir, exeName);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function getStreamRotation(videoStream) {
  const tagRotate = Number(videoStream?.tags?.rotate);
  if (Number.isFinite(tagRotate)) {
    return tagRotate;
  }
  const sideData = Array.isArray(videoStream?.side_data_list)
    ? videoStream.side_data_list
    : [];
  for (const entry of sideData) {
    const rot = Number(entry?.rotation);
    if (Number.isFinite(rot)) {
      return rot;
    }
  }
  return 0;
}

async function probeWithFfprobe(filePath, { execFileImpl, findBinaryImpl, timeoutMs }) {
  const ffprobeBin = findBinaryImpl("ffprobe");
  if (!ffprobeBin) {
    return { durationSec: 0, width: 0, height: 0 };
  }

  try {
    const res = await execFileImpl(
      ffprobeBin,
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { timeout: timeoutMs, windowsHide: true },
    );
    const parsed = JSON.parse(String(res?.stdout || "{}"));
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream =
      streams.find((s) => s?.codec_type === "video") || streams[0] || {};

    const rawDuration = Number(parsed?.format?.duration ?? videoStream?.duration ?? 0);
    const durationSec =
      Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

    let width = Number(videoStream?.width ?? 0);
    let height = Number(videoStream?.height ?? 0);
    if (!Number.isFinite(width) || width < 0) width = 0;
    if (!Number.isFinite(height) || height < 0) height = 0;

    const rotation = Math.abs(Math.round(getStreamRotation(videoStream))) % 180;
    if (rotation === 90 && width > 0 && height > 0) {
      [width, height] = [height, width];
    }

    return { durationSec, width, height };
  } catch {
    return { durationSec: 0, width: 0, height: 0 };
  }
}

function hasNonEmptyFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Extracts video duration/resolution via `ffprobe` and first-frame JPEG poster via `ffmpeg`.
 *
 * @param {string} videoPath
 * @param {string} coverOutPath
 * @param {{ execFileImpl?: Function, findBinaryImpl?: Function, timeoutMs?: number }} [options]
 * @returns {Promise<{ coverPath: string, durationSec: number, width: number, height: number }>}
 */
export async function extractVideoPosterAndMeta(
  videoPath,
  coverOutPath,
  options = {},
) {
  if (typeof videoPath !== "string" || !existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }
  if (typeof coverOutPath !== "string" || coverOutPath.trim() === "") {
    throw new Error("coverOutPath is required");
  }

  const execFileImpl =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;
  const findBinaryImpl =
    typeof options.findBinaryImpl === "function"
      ? options.findBinaryImpl
      : findFfmpegBinary;
  const totalTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_MEDIA_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;

  const ffmpegBin = findBinaryImpl("ffmpeg");
  if (!ffmpegBin) {
    throw new Error("ffmpeg binary not found");
  }

  mkdirSync(path.dirname(coverOutPath), { recursive: true });

  const remainingMs = () => Math.max(500, deadline - Date.now());
  const meta = await probeWithFfprobe(videoPath, {
    execFileImpl,
    findBinaryImpl,
    timeoutMs: Math.min(remainingMs(), 8000),
  });

  if (Date.now() >= deadline) {
    throw new Error("Video processing timed out before frame extraction");
  }

  const runFrameExtract = async (seekArg) => {
    rmSync(coverOutPath, { force: true });
    await execFileImpl(
      ffmpegBin,
      [
        "-ss",
        seekArg,
        "-i",
        videoPath,
        "-vframes",
        "1",
        "-vf",
        "scale=720:-2",
        "-q:v",
        "3",
        "-y",
        coverOutPath,
      ],
      { timeout: remainingMs(), windowsHide: true },
    );
  };

  let extracted = false;
  try {
    await runFrameExtract("00:00:00.5");
    extracted = hasNonEmptyFile(coverOutPath);
  } catch {
    extracted = false;
  }

  if (!extracted && Date.now() < deadline) {
    try {
      await runFrameExtract("0");
      extracted = hasNonEmptyFile(coverOutPath);
    } catch {
      extracted = false;
    }
  }

  if (!extracted) {
    rmSync(coverOutPath, { force: true });
    throw new Error(`Failed to extract video poster frame for ${videoPath}`);
  }

  return {
    coverPath: coverOutPath,
    durationSec: meta.durationSec,
    width: meta.width,
    height: meta.height,
  };
}

function readImageDimensionsFromHeader(filePath) {
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 10) {
      return { width: 0, height: 0 };
    }
    const view = buf.subarray(0, bytesRead);

    // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20)
    if (
      bytesRead >= 24 &&
      view[0] === 0x89 &&
      view[1] === 0x50 &&
      view[2] === 0x4e &&
      view[3] === 0x47
    ) {
      return {
        width: view.readUInt32BE(16),
        height: view.readUInt32BE(20),
      };
    }

    // GIF: GIF87a / GIF89a
    if (
      bytesRead >= 10 &&
      view[0] === 0x47 &&
      view[1] === 0x49 &&
      view[2] === 0x46
    ) {
      return {
        width: view.readUInt16LE(6),
        height: view.readUInt16LE(8),
      };
    }

    // BMP: BM
    if (bytesRead >= 26 && view[0] === 0x42 && view[1] === 0x4d) {
      return {
        width: Math.abs(view.readInt32LE(18)),
        height: Math.abs(view.readInt32LE(22)),
      };
    }

    // WebP: RIFF....WEBP
    if (
      bytesRead >= 30 &&
      view.toString("ascii", 0, 4) === "RIFF" &&
      view.toString("ascii", 8, 12) === "WEBP"
    ) {
      const chunk = view.toString("ascii", 12, 16);
      if (chunk === "VP8X" && bytesRead >= 30) {
        const w = 1 + (view[24] | (view[25] << 8) | (view[26] << 16));
        const h = 1 + (view[27] | (view[28] << 8) | (view[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === "VP8 " && bytesRead >= 30) {
        return {
          width: view.readUInt16LE(26) & 0x3fff,
          height: view.readUInt16LE(28) & 0x3fff,
        };
      }
      if (chunk === "VP8L" && bytesRead >= 25) {
        const bits = view.readUInt32LE(21);
        return {
          width: (bits & 0x3fff) + 1,
          height: ((bits >> 14) & 0x3fff) + 1,
        };
      }
    }

    // JPEG: FF D8 ... SOF markers
    if (view[0] === 0xff && view[1] === 0xd8) {
      let offset = 2;
      while (offset + 4 < bytesRead) {
        if (view[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (offset < bytesRead && view[offset] === 0xff) {
          offset += 1;
        }
        if (offset >= bytesRead) {
          break;
        }
        const marker = view[offset];
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) {
          break;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          continue;
        }
        if (offset + 2 > bytesRead) {
          break;
        }
        const segLen = view.readUInt16BE(offset);
        if (segLen < 2) {
          break;
        }
        const isSof =
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc;
        if (isSof && offset + 7 <= bytesRead) {
          return {
            height: view.readUInt16BE(offset + 3),
            width: view.readUInt16BE(offset + 5),
          };
        }
        offset += segLen;
      }
    }

    return { width: 0, height: 0 };
  } catch {
    return { width: 0, height: 0 };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Ensures image dimensions are extracted and converts `.heic`/`.heif` to a JPEG preview when possible.
 * Never throws if HEIC transcoding fails; returns empty `previewPath` cleanly.
 *
 * @param {string} imagePath
 * @param {string} previewDir
 * @param {string} itemId
 * @param {{ execFileImpl?: Function, findBinaryImpl?: Function, timeoutMs?: number }} [options]
 * @returns {Promise<{ previewPath: string, width: number, height: number }>}
 */
export async function ensureImagePreview(
  imagePath,
  previewDir,
  itemId,
  options = {},
) {
  if (typeof imagePath !== "string" || !existsSync(imagePath)) {
    throw new Error(`Image file not found: ${imagePath}`);
  }

  const execFileImpl =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;
  const findBinaryImpl =
    typeof options.findBinaryImpl === "function"
      ? options.findBinaryImpl
      : findFfmpegBinary;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_MEDIA_TIMEOUT_MS;

  let dims = readImageDimensionsFromHeader(imagePath);
  if (dims.width === 0 || dims.height === 0) {
    const probed = await probeWithFfprobe(imagePath, {
      execFileImpl,
      findBinaryImpl,
      timeoutMs: Math.min(timeoutMs, 8000),
    });
    dims = { width: probed.width, height: probed.height };
  }

  let previewPath = "";
  const ext = path.extname(imagePath).toLowerCase();
  if ((ext === ".heic" || ext === ".heif") && previewDir) {
    const safeId = sanitizeFilename(String(itemId || "preview"), "preview");
    const outPath = assertPathWithin(path.join(previewDir, `${safeId}.jpg`), [
      previewDir,
    ]);
    const ffmpegBin = findBinaryImpl("ffmpeg");
    if (ffmpegBin) {
      try {
        mkdirSync(previewDir, { recursive: true });
        await execFileImpl(
          ffmpegBin,
          ["-y", "-i", imagePath, "-frames:v", "1", "-q:v", "3", outPath],
          { timeout: timeoutMs, windowsHide: true },
        );
        if (hasNonEmptyFile(outPath)) {
          previewPath = outPath;
          if (dims.width === 0 || dims.height === 0) {
            dims = readImageDimensionsFromHeader(outPath);
          }
        } else {
          rmSync(outPath, { force: true });
        }
      } catch {
        rmSync(outPath, { force: true });
        previewPath = "";
      }
    }
  }

  return {
    previewPath,
    width: dims.width,
    height: dims.height,
  };
}

/**
 * Opens Windows Explorer selecting `filePath`, constrained strictly to `allowedRoots`.
 *
 * @param {string} filePath
 * @param {string[]} allowedRoots
 * @param {{ execFileImpl?: Function }} [options]
 * @returns {Promise<void>}
 */
export async function openInExplorer(filePath, allowedRoots, options = {}) {
  const resolved = assertPathWithin(filePath, allowedRoots);
  const execFileImpl =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;

  try {
    await execFileImpl("explorer.exe", [`/select,${resolved}`], {
      timeout: DEFAULT_ACTION_TIMEOUT_MS,
      windowsHide: false,
    });
  } catch (err) {
    // Windows explorer.exe frequently returns exit code 1 on success when signaling an active shell
    if (err && typeof err.code === "number" && err.code === 1 && !err.killed) {
      return;
    }
    throw err;
  }
}

/**
 * Opens an `http(s)://` URL or a local file/folder inside `allowedRoots` via PowerShell `Start-Process`.
 * Blocks dangerous schemes like `javascript:`, `file:`, `data:`, and `vbscript:`.
 *
 * @param {string} target
 * @param {string[]} allowedRoots
 * @param {{ execFileImpl?: Function }} [options]
 * @returns {Promise<void>}
 */
export async function openExternal(target, allowedRoots, options = {}) {
  if (
    typeof target !== "string" ||
    target.trim() === "" ||
    target.includes("\0")
  ) {
    throw new Error("Invalid external target");
  }

  const trimmed = target.trim();
  let safeTarget;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid URL: ${trimmed}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }
    safeTarget = parsed.href;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) {
    const scheme = trimmed.slice(0, trimmed.indexOf(":"));
    throw new Error(`Unsupported or dangerous protocol: ${scheme}:`);
  } else {
    safeTarget = assertPathWithin(trimmed, allowedRoots);
  }

  const execFileImpl =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;

  await execFileImpl(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", OPEN_EXTERNAL_PS_SCRIPT],
    {
      env: {
        ...process.env,
        DROP_OPEN_TARGET: safeTarget,
      },
      timeout: DEFAULT_ACTION_TIMEOUT_MS,
      windowsHide: true,
    },
  );
}

/**
 * Copies a local image inside `allowedRoots` into the Windows clipboard via `env.DROP_CLIP_IMAGE`.
 *
 * @param {string} imagePath
 * @param {string[]} allowedRoots
 * @param {{ execFileImpl?: Function }} [options]
 * @returns {Promise<void>}
 */
export async function copyImageToClipboard(
  imagePath,
  allowedRoots,
  options = {},
) {
  const resolved = assertPathWithin(imagePath, allowedRoots);
  if (!existsSync(resolved)) {
    throw new Error(`Image file not found: ${resolved}`);
  }

  const execFileImpl =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;

  await execFileImpl(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      CLIPBOARD_IMAGE_PS_SCRIPT,
    ],
    {
      env: {
        ...process.env,
        DROP_CLIP_IMAGE: resolved,
      },
      timeout: DEFAULT_ACTION_TIMEOUT_MS,
      windowsHide: true,
    },
  );
}

/**
 * Sends a non-blocking Windows toast notification asynchronously, silently degrading on failure.
 *
 * @param {string} title
 * @param {string} body
 * @param {{ spawnImpl?: Function }} [options]
 * @returns {void}
 */
export function sendWindowsToast(title, body, options = {}) {
  try {
    const hasCustomSpawn = typeof options.spawnImpl === "function";
    if (process.platform !== "win32" && !hasCustomSpawn) {
      return;
    }

    const spawnImpl = hasCustomSpawn ? options.spawnImpl : spawn;
    const child = spawnImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", TOAST_PS_SCRIPT],
      {
        env: {
          ...process.env,
          DROP_TOAST_TITLE: String(title ?? "桌面直传"),
          DROP_TOAST_BODY: String(body ?? ""),
        },
        windowsHide: true,
        stdio: "ignore",
      },
    );

    if (child && typeof child.on === "function") {
      child.on("error", () => {});
    }
    if (child && typeof child.unref === "function") {
      child.unref();
    }
    const timer = setTimeout(() => {
      try {
        child?.kill?.();
      } catch {
        // ignore kill failure
      }
    }, 8000);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
  } catch {
    // Non-blocking toast must never impact caller
  }
}
