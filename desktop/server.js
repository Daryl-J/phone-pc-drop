import { randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open as openFsFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import { saveDesktopSettings } from "./config.js";
import {
  assertPathWithin,
  ensureDirs,
  moveToRecycleBin,
  sanitizeFilename,
} from "./files.js";
import {
  copyImageToClipboard,
  findFfmpegBinary,
  openExternal,
  openInExplorer,
} from "./media.js";

const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return typeof pkg?.version === "string" && pkg.version.trim()
      ? pkg.version.trim()
      : "1.2.0";
  } catch {
    return "1.2.0";
  }
})();

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 43821;
const SSE_HEARTBEAT_MS = 25_000;
const MAX_COVER_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_SEND_TO_PHONE_BYTES = 262144000; // 250 MB
const MAX_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const GITHUB_LATEST_RELEASE_API =
  "https://api.github.com/repos/Daryl-J/phone-pc-drop/releases/latest";

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function parseSemverParts(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .split("-")[0];
  if (!/^\d+(\.\d+){0,2}$/.test(cleaned)) {
    return null;
  }
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10));
  while (parts.length < 3) parts.push(0);
  return parts;
}

function isNewerVersion(candidate, current) {
  const a = parseSemverParts(candidate);
  const b = parseSemverParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".epub": "application/epub+zip",
  ".apk": "application/vnd.android.package-archive",
  ".csv": "text/csv; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
};

const COVER_EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
};

const COVER_MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function mimeForFile(filePath, fallback = "application/octet-stream") {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || fallback;
}

function uniqueRoots(roots) {
  const result = [];
  const seen = new Set();
  for (const r of roots) {
    if (typeof r !== "string" || r.trim() === "") continue;
    const resolved = path.resolve(r);
    const key = resolved.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseSingleByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return { kind: "full" };
  }
  const trimmed = String(rangeHeader).trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: "full" };
  }
  // RFC 7233 §4.1 allows ignoring multi-range requests and returning 200 full entity
  if (trimmed.includes(",")) {
    return { kind: "full" };
  }
  const match = trimmed.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) {
    return { kind: "invalid" };
  }

  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) {
    return { kind: "invalid" };
  }
  if (totalSize === 0) {
    return { kind: "invalid" };
  }

  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "invalid" };
    }
    const start = Math.max(0, totalSize - suffix);
    const end = totalSize - 1;
    return { kind: "partial", start, end };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "invalid" };
  }

  if (!endStr) {
    return { kind: "partial", start, end: totalSize - 1 };
  }

  const parsedEnd = Number(endStr);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: "invalid" };
  }

  return {
    kind: "partial",
    start,
    end: Math.min(parsedEnd, totalSize - 1),
  };
}

function streamFileWithRange(req, res, filePath, contentType) {
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    sendJson(res, 404, { error: "Media file not found on disk" });
    return;
  }
  if (!stats.isFile()) {
    sendJson(res, 404, { error: "Media path is not a file" });
    return;
  }

  const totalSize = stats.size;
  const parsedRange = parseSingleByteRange(req.headers.range, totalSize);

  if (parsedRange.kind === "invalid") {
    res.writeHead(416, {
      "Content-Range": `bytes */${totalSize}`,
      "Accept-Ranges": "bytes",
      "Content-Length": "0",
      "Cache-Control": "no-cache",
    });
    res.end();
    return;
  }

  if (parsedRange.kind === "partial") {
    const { start, end } = parsedRange;
    const length = end - start + 1;
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Length": String(length),
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start, end });
    res.on("close", () => stream.destroy());
    stream.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Failed to stream media range" });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(totalSize),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  res.on("close", () => stream.destroy());
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Failed to stream media file" });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

async function readRequestBuffer(req, maxBytes) {
  const declaredLen = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    const err = new Error("Payload too large");
    err.statusCode = 413;
    throw err;
  }

  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      const err = new Error("Payload too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}

async function parseUploadedCover(req) {
  const contentTypeHeader = String(req.headers["content-type"] || "");
  const rawType = contentTypeHeader.split(";")[0].trim().toLowerCase();
  const isMultipart = rawType === "multipart/form-data";

  const rawBuf = await readRequestBuffer(
    req,
    isMultipart
      ? MAX_COVER_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
      : MAX_COVER_UPLOAD_BYTES,
  );

  let imageBuf;
  let mimeType = "";
  let filename = "";

  if (isMultipart) {
    let formData;
    try {
      const webReq = new Request("http://127.0.0.1/upload", {
        method: "POST",
        headers: { "content-type": contentTypeHeader },
        body: rawBuf,
      });
      formData = await webReq.formData();
    } catch {
      const err = new Error("Invalid multipart form payload");
      err.statusCode = 400;
      throw err;
    }

    let picked = formData.get("cover") || formData.get("file");
    if (!picked || typeof picked === "string") {
      for (const [, val] of formData.entries()) {
        if (val && typeof val === "object" && typeof val.arrayBuffer === "function") {
          picked = val;
          break;
        }
      }
    }

    if (!picked || typeof picked === "string" || typeof picked.arrayBuffer !== "function") {
      const err = new Error("Missing cover image file in form data");
      err.statusCode = 400;
      throw err;
    }

    mimeType = String(picked.type || "").split(";")[0].trim().toLowerCase();
    filename = String(picked.name || "");
    imageBuf = Buffer.from(await picked.arrayBuffer());
  } else {
    mimeType = rawType;
    imageBuf = rawBuf;
  }

  if (!imageBuf || imageBuf.byteLength === 0) {
    const err = new Error("Uploaded cover image is empty");
    err.statusCode = 400;
    throw err;
  }
  if (imageBuf.byteLength > MAX_COVER_UPLOAD_BYTES) {
    const err = new Error("Cover image exceeds 10 MiB limit");
    err.statusCode = 413;
    throw err;
  }

  if (!mimeType || mimeType === "application/octet-stream") {
    const inferredExt = path.extname(filename).toLowerCase();
    mimeType = COVER_MIME_BY_EXT[inferredExt] || "";
  }

  if (!mimeType.startsWith("image/") || mimeType === "image/svg+xml") {
    const err = new Error("Only raster image/* uploads are supported");
    err.statusCode = 415;
    throw err;
  }

  const head = imageBuf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype") || head.startsWith("<html")) {
    const err = new Error("Uploaded file appears to be HTML rather than an image");
    err.statusCode = 400;
    throw err;
  }

  const extFromName = path.extname(filename).toLowerCase();
  const ext =
    COVER_EXT_BY_MIME[mimeType] ||
    (COVER_MIME_BY_EXT[extFromName] ? extFromName : ".jpg");

  return { imageBuf, ext };
}

async function writeAllToFileHandle(handle, buf) {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new Error("Failed to write temporary upload file");
    }
    offset += bytesWritten;
  }
}

async function streamRawUploadToTempFile(req, tmpPath, maxBytes) {
  const declaredLen = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    const err = new Error("文件超过 250 MB 上限");
    err.statusCode = 413;
    throw err;
  }

  let totalBytes = 0;
  const handle = await openFsFile(tmpPath, "w");
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        const err = new Error("文件超过 250 MB 上限");
        err.statusCode = 413;
        throw err;
      }
      if (buf.byteLength > 0) {
        await writeAllToFileHandle(handle, buf);
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }

  return totalBytes;
}

function parseMultipartPartHeaders(headerText) {
  let name = "";
  let filename = "";
  let hasFilename = false;
  let contentType = "";

  for (const line of headerText.split(/\r?\n/)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key === "content-disposition") {
      const nameMatch = val.match(/;\s*name="([^"]*)"/i);
      if (nameMatch) name = nameMatch[1];

      const extMatch = val.match(/;\s*filename\*=(?:UTF-8|utf-8)''([^;\s]+)/i);
      if (extMatch) {
        hasFilename = true;
        try {
          filename = decodeURIComponent(extMatch[1]);
        } catch {
          filename = extMatch[1];
        }
      } else {
        const fileMatch = val.match(/;\s*filename="([^"]*)"/i);
        if (fileMatch) {
          hasFilename = true;
          filename = fileMatch[1];
        }
      }
    } else if (key === "content-type") {
      contentType = val.split(";")[0].trim().toLowerCase();
    }
  }

  return { name, filename, hasFilename, contentType };
}

async function streamMultipartUploadToTempFile(req, contentTypeHeader, tmpPath, maxFileBytes) {
  const boundaryMatch = String(contentTypeHeader || "").match(
    /boundary=(?:"([^"]+)"|([^;\s]+))/i,
  );
  const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2] || "").trim() : "";
  if (!boundary) {
    const err = new Error("Missing multipart boundary");
    err.statusCode = 400;
    throw err;
  }

  const declaredLen = Number(req.headers["content-length"]);
  if (
    Number.isFinite(declaredLen) &&
    declaredLen > maxFileBytes + MAX_MULTIPART_OVERHEAD_BYTES * 4
  ) {
    const err = new Error("文件超过 250 MB 上限");
    err.statusCode = 413;
    throw err;
  }

  const firstDelimiter = Buffer.from(`--${boundary}`);
  const nextDelimiter = Buffer.from(`\r\n--${boundary}`);
  const headerEnd = Buffer.from("\r\n\r\n");

  let state = "PREAMBLE";
  let pending = Buffer.alloc(0);
  let currentPart = null;
  let fileHandle = null;
  let fileOpened = false;
  let fileBytes = 0;
  let rawFileName = "";
  let fileMime = "";
  const fields = {};

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = pending.length === 0 ? buf : Buffer.concat([pending, buf]);

      let progress = true;
      while (progress && state !== "DONE") {
        progress = false;

        if (state === "PREAMBLE") {
          const idx = pending.indexOf(firstDelimiter);
          if (idx === -1) {
            const keep = Math.min(pending.length, firstDelimiter.length + 4);
            pending = keep > 0 ? Buffer.from(pending.subarray(pending.length - keep)) : Buffer.alloc(0);
            break;
          }
          const afterPos = idx + firstDelimiter.length;
          if (pending.length < afterPos + 2) {
            pending = Buffer.from(pending.subarray(idx));
            break;
          }
          if (pending[afterPos] === 0x2d && pending[afterPos + 1] === 0x2d) {
            state = "DONE";
            pending = Buffer.alloc(0);
            break;
          }
          if (pending[afterPos] === 0x0d && pending[afterPos + 1] === 0x0a) {
            pending = Buffer.from(pending.subarray(afterPos + 2));
            state = "HEADERS";
            progress = true;
            continue;
          }
          const err = new Error("Invalid multipart preamble delimiter");
          err.statusCode = 400;
          throw err;
        }

        if (state === "HEADERS") {
          const idx = pending.indexOf(headerEnd);
          if (idx === -1) {
            if (pending.length > 64 * 1024) {
              const err = new Error("Multipart headers too large");
              err.statusCode = 400;
              throw err;
            }
            break;
          }
          const meta = parseMultipartPartHeaders(pending.subarray(0, idx).toString("utf8"));
          pending = Buffer.from(pending.subarray(idx + 4));

          const treatAsFile = !fileOpened && (meta.hasFilename || meta.name === "file");
          if (treatAsFile) {
            fileOpened = true;
            rawFileName = meta.filename || "upload.bin";
            fileMime = meta.contentType || "";
            fileHandle = await openFsFile(tmpPath, "w");
            currentPart = { isFile: true, name: meta.name };
          } else {
            currentPart = {
              isFile: false,
              name: meta.name,
              chunks: [],
              byteLength: 0,
            };
          }
          state = "BODY";
          progress = true;
          continue;
        }

        if (state === "BODY") {
          const idx = pending.indexOf(nextDelimiter);
          if (idx !== -1) {
            const tail = pending.subarray(0, idx);
            if (currentPart.isFile) {
              fileBytes += tail.byteLength;
              if (fileBytes > maxFileBytes) {
                const err = new Error("文件超过 250 MB 上限");
                err.statusCode = 413;
                throw err;
              }
              if (tail.byteLength > 0) {
                await writeAllToFileHandle(fileHandle, tail);
              }
              await fileHandle.close();
              fileHandle = null;
            } else {
              currentPart.byteLength += tail.byteLength;
              if (currentPart.byteLength > 256 * 1024) {
                const err = new Error("Multipart text field too large");
                err.statusCode = 413;
                throw err;
              }
              if (tail.byteLength > 0) {
                currentPart.chunks.push(Buffer.from(tail));
              }
              if (currentPart.name) {
                fields[currentPart.name] = Buffer.concat(currentPart.chunks).toString("utf8");
              }
            }
            currentPart = null;
            pending = Buffer.from(pending.subarray(idx + nextDelimiter.length));
            state = "BOUNDARY_TAIL";
            progress = true;
            continue;
          }

          const keepTail = nextDelimiter.length + 2;
          const safeLen = pending.length - keepTail;
          if (safeLen > 0) {
            const slice = pending.subarray(0, safeLen);
            if (currentPart.isFile) {
              fileBytes += slice.byteLength;
              if (fileBytes > maxFileBytes) {
                const err = new Error("文件超过 250 MB 上限");
                err.statusCode = 413;
                throw err;
              }
              await writeAllToFileHandle(fileHandle, slice);
            } else {
              currentPart.byteLength += slice.byteLength;
              if (currentPart.byteLength > 256 * 1024) {
                const err = new Error("Multipart text field too large");
                err.statusCode = 413;
                throw err;
              }
              currentPart.chunks.push(Buffer.from(slice));
            }
            pending = Buffer.from(pending.subarray(safeLen));
          }
          break;
        }

        if (state === "BOUNDARY_TAIL") {
          if (pending.length < 2) {
            break;
          }
          if (pending[0] === 0x2d && pending[1] === 0x2d) {
            state = "DONE";
            pending = Buffer.alloc(0);
            break;
          }
          if (pending[0] === 0x0d && pending[1] === 0x0a) {
            pending = Buffer.from(pending.subarray(2));
            state = "HEADERS";
            progress = true;
            continue;
          }
          const err = new Error("Invalid multipart boundary termination");
          err.statusCode = 400;
          throw err;
        }
      }
    }

    if (state !== "DONE") {
      const err = new Error("Incomplete multipart form payload");
      err.statusCode = 400;
      throw err;
    }

    return {
      hasFile: fileOpened,
      fileBytes,
      rawFileName,
      fileMime,
      fields,
    };
  } finally {
    if (fileHandle !== null) {
      await fileHandle.close().catch(() => {});
    }
  }
}

/**
 * Creates the local loopback HTTP server (RFC 7233 Range streaming + SSE + static desktop UI).
 *
 * @param {{
 *   config: ReturnType<import('./config.js').loadDesktopConfig>,
 *   store: ReturnType<import('./db.js').openLocalDb>,
 *   syncEngine?: ReturnType<import('./sync.js').createSyncEngine>,
 *   mediaActions?: {
 *     openInExplorer?: Function,
 *     openExternal?: Function,
 *     copyImageToClipboard?: Function,
 *     moveToRecycleBin?: Function,
 *   },
 *   enricher?: ReturnType<import('./enricher.js').createEnricher>,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createDesktopServer({
  config,
  store,
  syncEngine,
  mediaActions = {},
  enricher,
  fetchImpl,
}) {
  const fetchFn = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  const uiRoot = path.resolve(import.meta.dirname, "ui");
  const initialMediaRoots = uniqueRoots([
    config?.dropDir,
    config?.videosDir,
    config?.imagesDir,
    config?.filesDir,
  ]);
  const getAllowedMediaRoots = () =>
    uniqueRoots([
      ...initialMediaRoots,
      config?.dropDir,
      config?.videosDir,
      config?.imagesDir,
      config?.filesDir,
    ]);
  const allowedCoverRoots = uniqueRoots([config?.coversDir]);
  const allowedPreviewRoots = uniqueRoots([config?.previewsDir]);
  const getAllowedDropRoots = () => uniqueRoots([config?.dropDir]);

  const openInExplorerImpl =
    typeof mediaActions.openInExplorer === "function"
      ? mediaActions.openInExplorer
      : openInExplorer;
  const openExternalImpl =
    typeof mediaActions.openExternal === "function"
      ? mediaActions.openExternal
      : openExternal;
  const copyImageImpl =
    typeof mediaActions.copyImageToClipboard === "function"
      ? mediaActions.copyImageToClipboard
      : copyImageToClipboard;
  const moveToRecycleBinImpl =
    typeof mediaActions.moveToRecycleBin === "function"
      ? mediaActions.moveToRecycleBin
      : moveToRecycleBin;

  const sseClients = new Set();

  const heartbeatTimer = setInterval(() => {
    for (const clientRes of sseClients) {
      try {
        clientRes.write(": keepalive\n\n");
      } catch {
        sseClients.delete(clientRes);
        try {
          clientRes.destroy();
        } catch {
          // ignore destroy errors
        }
      }
    }
  }, SSE_HEARTBEAT_MS);
  if (typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(frame);
      } catch {
        sseClients.delete(clientRes);
        try {
          clientRes.destroy();
        } catch {
          // ignore destroy errors
        }
      }
    }
  }

  function currentStatus() {
    return syncEngine && typeof syncEngine.getStatus === "function"
      ? syncEngine.getStatus()
      : null;
  }

  function serializeSettings() {
    const apiUrl = String(config?.apiUrl || "").trim().replace(/\/+$/, "");
    const hasToken = Boolean(String(config?.apiToken || "").trim());
    return {
      apiUrl,
      hasToken,
      dropDir: String(config?.dropDir || ""),
      configured: Boolean(apiUrl && hasToken),
    };
  }

  function serveStaticUi(req, res, pathname) {
    const relPath =
      pathname === "/" || pathname === "/index.html"
        ? "index.html"
        : pathname.replace(/^\/+/, "");

    if (!relPath || relPath.includes("..") || relPath.includes("\0")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    let resolved;
    try {
      resolved = assertPathWithin(path.join(uiRoot, relPath), [uiRoot]);
    } catch {
      sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    if (!existsSync(resolved)) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    let stats;
    try {
      stats = statSync(resolved);
    } catch {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    if (!stats.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const content = readFileSync(resolved);
    res.writeHead(200, {
      "Content-Type": mimeForFile(resolved),
      "Content-Length": String(content.byteLength),
      "Cache-Control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(content);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const reqUrl = new URL(
        req.url || "/",
        `http://${req.headers.host || DEFAULT_HOST}`,
      );
      const { pathname, searchParams } = reqUrl;

      if (method === "GET" && pathname === "/api/local/health") {
        const itemCount =
          typeof store.countItems === "function"
            ? store.countItems()
            : store.listItems({ limit: 10000 }).length;
        sendJson(res, 200, {
          ok: true,
          version: APP_VERSION,
          status: currentStatus(),
          dropDir: config.dropDir,
          cloudConfigured: Boolean(config.apiUrl && config.apiToken),
          ffmpegReady: Boolean(findFfmpegBinary("ffmpeg")),
          itemCount,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/local/check-update") {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8000);
        timer.unref?.();
        try {
          const releaseRes = await fetchFn(GITHUB_LATEST_RELEASE_API, {
            method: "GET",
            headers: {
              accept: "application/vnd.github+json",
              "user-agent": `DesktopDrop/${APP_VERSION}`,
            },
            signal: ac.signal,
          });
          if (!releaseRes.ok) {
            sendJson(res, 200, {
              ok: false,
              currentVersion: APP_VERSION,
              error: `检查更新返回 HTTP ${releaseRes.status}`,
            });
            return;
          }
          const release = await releaseRes.json();
          const tagName = String(release?.tag_name || "").trim();
          const latestVersion = tagName.replace(/^v/i, "");
          const assets = Array.isArray(release?.assets) ? release.assets : [];
          const setupAsset = assets.find((a) =>
            typeof a?.name === "string" && /-setup\.exe$/i.test(a.name),
          );
          const releaseUrl =
            typeof release?.html_url === "string" &&
            release.html_url.startsWith("https://github.com/")
              ? release.html_url
              : "https://github.com/Daryl-J/phone-pc-drop/releases/latest";
          const installerUrl =
            typeof setupAsset?.browser_download_url === "string" &&
            setupAsset.browser_download_url.startsWith("https://github.com/")
              ? setupAsset.browser_download_url
              : "";
          sendJson(res, 200, {
            ok: true,
            currentVersion: APP_VERSION,
            latestVersion: latestVersion || APP_VERSION,
            hasUpdate: Boolean(latestVersion && isNewerVersion(latestVersion, APP_VERSION)),
            releaseUrl,
            installerUrl,
          });
        } catch (updateErr) {
          sendJson(res, 200, {
            ok: false,
            currentVersion: APP_VERSION,
            error:
              updateErr?.name === "AbortError"
                ? "连接 GitHub 超时"
                : updateErr instanceof Error
                  ? updateErr.message
                  : "检查更新失败",
          });
        } finally {
          clearTimeout(timer);
        }
        return;
      }

      if (method === "GET" && pathname === "/api/local/items") {
        const kind = searchParams.get("kind") || "";
        const q = searchParams.get("q") || "";
        const limitRaw = searchParams.get("limit");
        const limit =
          limitRaw !== null && Number.isInteger(Number(limitRaw)) && Number(limitRaw) > 0
            ? Number(limitRaw)
            : 200;
        const items = store.listItems({ kind, q, limit });
        sendJson(res, 200, {
          items,
          status: currentStatus(),
          dropDir: config.dropDir,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/local/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        sseClients.add(res);

        const cleanupClient = () => {
          sseClients.delete(res);
        };
        req.on("close", cleanupClient);
        res.on("close", cleanupClient);
        res.on("error", cleanupClient);
        return;
      }

      if (method === "GET" && pathname === "/api/local/settings") {
        sendJson(res, 200, serializeSettings());
        return;
      }

      if (method === "POST" && pathname === "/api/local/settings") {
        const rawBuf = await readRequestBuffer(req, 64 * 1024);
        let body;
        try {
          body = JSON.parse(rawBuf.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "JSON body must be an object" });
          return;
        }

        let nextApiUrl;
        if (
          Object.hasOwn(body, "apiUrl") &&
          body.apiUrl !== undefined &&
          body.apiUrl !== null
        ) {
          if (typeof body.apiUrl !== "string") {
            sendJson(res, 400, { error: "云端服务地址格式无效" });
            return;
          }
          const trimmedUrl = body.apiUrl.trim().replace(/\/+$/, "");
          let parsedUrl;
          try {
            parsedUrl = new URL(trimmedUrl);
          } catch {
            sendJson(res, 400, { error: "云端服务地址不是有效的 URL" });
            return;
          }
          const isAllowedScheme =
            parsedUrl.protocol === "https:" ||
            (parsedUrl.protocol === "http:" &&
              parsedUrl.hostname === "127.0.0.1");
          if (!isAllowedScheme) {
            sendJson(res, 400, {
              error: "云端地址必须使用 https://（或本地调试 http://127.0.0.1）",
            });
            return;
          }
          nextApiUrl = trimmedUrl;
        }

        let nextApiToken;
        if (
          Object.hasOwn(body, "apiToken") &&
          body.apiToken !== undefined &&
          body.apiToken !== null
        ) {
          if (typeof body.apiToken !== "string") {
            sendJson(res, 400, { error: "访问口令格式无效" });
            return;
          }
          const trimmedToken = body.apiToken.trim();
          if (trimmedToken.length > 0) {
            nextApiToken = trimmedToken;
          }
        }

        let nextDropDir;
        if (
          Object.hasOwn(body, "dropDir") &&
          body.dropDir !== undefined &&
          body.dropDir !== null
        ) {
          if (typeof body.dropDir !== "string" || body.dropDir.includes("\0")) {
            sendJson(res, 400, { error: "桌面保存目录格式无效" });
            return;
          }
          const trimmedDrop = body.dropDir.trim();
          if (trimmedDrop.length > 0) {
            nextDropDir = path.resolve(trimmedDrop);
          }
        }

        const patch = {};
        if (nextApiUrl !== undefined) patch.apiUrl = nextApiUrl;
        if (nextApiToken !== undefined) patch.apiToken = nextApiToken;
        if (nextDropDir !== undefined) patch.dropDir = nextDropDir;

        if (config.dataDir && Object.keys(patch).length > 0) {
          saveDesktopSettings(config.dataDir, patch);
        }

        if (nextApiUrl !== undefined) {
          config.apiUrl = nextApiUrl;
        }
        if (nextApiToken !== undefined) {
          config.apiToken = nextApiToken;
        }
        if (nextDropDir !== undefined) {
          config.dropDir = nextDropDir;
          config.videosDir = path.join(nextDropDir, "视频");
          config.imagesDir = path.join(nextDropDir, "图片");
          config.filesDir = path.join(nextDropDir, "文件");
          ensureDirs([
            config.dropDir,
            config.videosDir,
            config.imagesDir,
            config.filesDir,
          ]);
        }

        const liveApiUrl = String(config.apiUrl || "").trim().replace(/\/+$/, "");
        const liveApiToken = String(config.apiToken || "").trim();
        let connected = false;
        let errorMsg = "";

        if (!liveApiUrl || !liveApiToken) {
          errorMsg = "尚未配置访问口令（DROP_API_TOKEN）";
        } else {
          try {
            const healthRes = await fetchFn(`${liveApiUrl}/api/health`, {
              method: "GET",
              headers: { authorization: `Bearer ${liveApiToken}` },
              signal: AbortSignal.timeout(10_000),
            });
            if (healthRes.ok) {
              connected = true;
            } else {
              let detail = `HTTP ${healthRes.status}`;
              try {
                const errJson = await healthRes.json();
                if (errJson?.error) detail = errJson.error;
              } catch {
                // ignore non-JSON body
              }
              errorMsg =
                healthRes.status === 401
                  ? "访问口令无效（HTTP 401）"
                  : `云端健康检查失败：${detail}`;
            }
          } catch (err) {
            errorMsg = err instanceof Error ? err.message : String(err);
          }
        }

        if (connected && syncEngine && typeof syncEngine.syncOnce === "function") {
          try {
            await syncEngine.syncOnce();
          } catch {
            // syncOnce reports status errors internally
          }
        }

        const responsePayload = {
          ok: true,
          connected,
          settings: serializeSettings(),
        };
        if (errorMsg) {
          responsePayload.error = errorMsg;
        }
        sendJson(res, 200, responsePayload);
        return;
      }

      if (method === "POST" && pathname === "/api/local/pair-code") {
        const apiUrl = String(config?.apiUrl || "").trim().replace(/\/+$/, "");
        const apiToken = String(config?.apiToken || "").trim();
        if (!apiUrl || !apiToken) {
          sendJson(res, 400, {
            error: "请先在「设置」中配置云端服务地址和访问口令",
          });
          return;
        }

        let upstreamRes;
        try {
          upstreamRes = await fetchFn(`${apiUrl}/api/pair/create`, {
            method: "POST",
            headers: { authorization: `Bearer ${apiToken}` },
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          sendJson(res, 502, {
            error: `无法连接云端生成配对码：${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }

        let data = null;
        try {
          data = await upstreamRes.json();
        } catch {
          data = null;
        }

        if (!upstreamRes.ok || !data?.code) {
          const status =
            upstreamRes.status >= 400 && upstreamRes.status < 600
              ? upstreamRes.status
              : 502;
          sendJson(res, status, {
            error: data?.error || `生成配对码失败（HTTP ${upstreamRes.status}）`,
          });
          return;
        }

        const code = String(data.code);
        sendJson(res, 200, {
          ok: true,
          code,
          expiresAt: data.expiresAt,
          ttlSec: Number(data.ttlSec ?? 90),
          webUrl: `${apiUrl}/?pair=${code}`,
          apkUrl: `desktopdrop://pair?server=${encodeURIComponent(apiUrl)}&code=${code}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/local/open-drop-dir") {
        const dropRoots = getAllowedDropRoots();
        ensureDirs([config.dropDir]);
        const safeDir = assertPathWithin(config.dropDir, dropRoots);
        await openExternalImpl(safeDir, dropRoots);
        sendJson(res, 200, { ok: true, dropDir: safeDir });
        return;
      }

      if (method === "POST" && pathname === "/api/local/sync-now") {
        if (!syncEngine || typeof syncEngine.syncOnce !== "function") {
          sendJson(res, 503, { error: "Sync engine unavailable" });
          return;
        }
        const result = await syncEngine.syncOnce();
        sendJson(res, 200, {
          ok: result?.ok !== false,
          result,
          status: currentStatus(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/local/send-to-phone") {
        if (!syncEngine || typeof syncEngine.sendToPhone !== "function") {
          sendJson(res, 503, { error: "Sync engine unavailable" });
          return;
        }

        const requestAbort = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) {
            requestAbort.abort();
          }
        };
        res.on("close", onClientClose);

        const contentTypeHeader = String(req.headers["content-type"] || "");
        const rawContentType = contentTypeHeader.split(";")[0].trim().toLowerCase();

        if (rawContentType === "application/json") {
          try {
            const rawBuf = await readRequestBuffer(req, 1024 * 1024);
            let body;
            try {
              body = JSON.parse(rawBuf.toString("utf8"));
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body" });
              return;
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) {
              sendJson(res, 400, { error: "JSON body must be an object" });
              return;
            }

            let item;
            if (typeof body.localPath === "string" && body.localPath.trim() !== "") {
              const mediaRoots = getAllowedMediaRoots();
              let resolvedPath;
              try {
                resolvedPath = assertPathWithin(body.localPath, mediaRoots);
              } catch {
                sendJson(res, 403, { error: "Forbidden local path" });
                return;
              }
              let stats;
              try {
                stats = statSync(resolvedPath);
              } catch {
                sendJson(res, 404, { error: "Local file not found" });
                return;
              }
              if (!stats.isFile()) {
                sendJson(res, 400, { error: "Local path is not a file" });
                return;
              }
              const fileName = sanitizeFilename(
                body.fileName || path.basename(resolvedPath),
                "upload.bin",
              );
              const mimeType =
                typeof body.mimeType === "string" && body.mimeType.trim()
                  ? body.mimeType.split(";")[0].trim().toLowerCase()
                  : mimeForFile(resolvedPath).split(";")[0].trim().toLowerCase();
              item = await syncEngine.sendToPhone({
                filePath: resolvedPath,
                fileName,
                mimeType,
                title: body.title,
                signal: requestAbort.signal,
                onProgress: (p) => broadcast("outbox:progress", { fileName, ...p }),
              });
            } else {
              const textVal = typeof body.text === "string" ? body.text.trim() : "";
              const urlVal = typeof body.url === "string" ? body.url.trim() : "";
              if (!textVal && !urlVal) {
                sendJson(res, 400, { error: "text, url, or localPath is required" });
                return;
              }
              item = await syncEngine.sendToPhone({
                text: textVal || undefined,
                url: urlVal || undefined,
                title: typeof body.title === "string" ? body.title : undefined,
                signal: requestAbort.signal,
              });
            }

            broadcast("outbox:updated", { item });
            sendJson(res, 201, { ok: true, item });
            return;
          } finally {
            res.off("close", onClientClose);
          }
        }

        const tmpDir = path.join(config.dataDir, "tmp");
        ensureDirs([tmpDir]);
        const tmpPath = assertPathWithin(
          path.join(tmpDir, `send-${Date.now()}-${randomUUID()}.tmp`),
          [tmpDir],
        );

        try {
          let item;
          if (rawContentType === "multipart/form-data") {
            const parsed = await streamMultipartUploadToTempFile(
              req,
              contentTypeHeader,
              tmpPath,
              MAX_SEND_TO_PHONE_BYTES,
            );
            if (parsed.hasFile) {
              if (parsed.fileBytes <= 0) {
                sendJson(res, 400, { error: "Uploaded file is empty" });
                return;
              }
              const fileName = sanitizeFilename(parsed.rawFileName, "upload.bin");
              const mimeType =
                parsed.fileMime && parsed.fileMime !== "application/octet-stream"
                  ? parsed.fileMime
                  : mimeForFile(fileName, parsed.fileMime || "application/octet-stream")
                      .split(";")[0]
                      .trim()
                      .toLowerCase();
              item = await syncEngine.sendToPhone({
                filePath: tmpPath,
                fileName,
                mimeType,
                title: parsed.fields.title,
                signal: requestAbort.signal,
                onProgress: (p) => broadcast("outbox:progress", { fileName, ...p }),
              });
            } else {
              const textVal =
                typeof parsed.fields.text === "string"
                  ? parsed.fields.text.trim()
                  : "";
              const urlVal =
                typeof parsed.fields.url === "string"
                  ? parsed.fields.url.trim()
                  : "";
              if (!textVal && !urlVal) {
                sendJson(res, 400, { error: "Either file or text/url is required" });
                return;
              }
              item = await syncEngine.sendToPhone({
                text: textVal || undefined,
                url: urlVal || undefined,
                title: parsed.fields.title,
                signal: requestAbort.signal,
              });
            }
          } else {
            const rawName =
              searchParams.get("name") || searchParams.get("filename") || "upload.bin";
            const fileName = sanitizeFilename(rawName, "upload.bin");
            const queryMime = String(searchParams.get("type") || "")
              .split(";")[0]
              .trim()
              .toLowerCase();
            const headerMime =
              rawContentType && rawContentType !== "application/octet-stream"
                ? rawContentType
                : "";
            const mimeType =
              queryMime ||
              headerMime ||
              mimeForFile(fileName).split(";")[0].trim().toLowerCase();

            const totalBytes = await streamRawUploadToTempFile(
              req,
              tmpPath,
              MAX_SEND_TO_PHONE_BYTES,
            );
            if (totalBytes <= 0) {
              sendJson(res, 400, { error: "Uploaded file is empty" });
              return;
            }
            item = await syncEngine.sendToPhone({
              filePath: tmpPath,
              fileName,
              mimeType,
              signal: requestAbort.signal,
              onProgress: (p) => broadcast("outbox:progress", { fileName, ...p }),
            });
          }

          broadcast("outbox:updated", { item });
          sendJson(res, 201, { ok: true, item });
          return;
        } finally {
          res.off("close", onClientClose);
          rmSync(tmpPath, { force: true });
        }
      }

      if (method === "GET" && pathname === "/api/local/outbox") {
        if (!syncEngine || typeof syncEngine.listOutbox !== "function") {
          sendJson(res, 503, { error: "Sync engine unavailable" });
          return;
        }
        const result = await syncEngine.listOutbox();
        const items = Array.isArray(result)
          ? result
          : Array.isArray(result?.items)
            ? result.items
            : [];
        sendJson(res, 200, { ok: true, items });
        return;
      }

      const outboxDeleteMatch = pathname.match(/^\/api\/local\/outbox\/([^/]+)$/);
      if (outboxDeleteMatch && method === "DELETE") {
        const id = decodeSegment(outboxDeleteMatch[1]);
        if (!id) {
          sendJson(res, 400, { error: "Invalid outbox item ID" });
          return;
        }
        if (!syncEngine || typeof syncEngine.cancelOutbox !== "function") {
          sendJson(res, 503, { error: "Sync engine unavailable" });
          return;
        }
        await syncEngine.cancelOutbox(id);
        broadcast("outbox:updated", { id, cancelled: true });
        sendJson(res, 200, { ok: true, id });
        return;
      }

      // GET|HEAD /api/local/media/:id
      const mediaMatch = pathname.match(/^\/api\/local\/media\/([^/]+)$/);
      if (mediaMatch && (method === "GET" || method === "HEAD")) {
        const id = decodeSegment(mediaMatch[1]);
        if (!id) {
          sendJson(res, 400, { error: "Invalid item ID" });
          return;
        }
        const item = store.getItem(id);
        if (!item) {
          sendJson(res, 404, { error: "Item not found" });
          return;
        }

        const wantPreview = searchParams.get("preview") === "1";
        let targetPath;
        let roots;
        let fallbackMime;

        if (wantPreview && item.preview_path) {
          targetPath = item.preview_path;
          roots = allowedPreviewRoots;
          fallbackMime = "image/jpeg";
        } else {
          targetPath = item.local_path;
          roots = getAllowedMediaRoots();
          fallbackMime = item.mime_type || "application/octet-stream";
        }

        if (!targetPath) {
          sendJson(res, 404, { error: "Media file not available" });
          return;
        }

        let resolvedPath;
        try {
          resolvedPath = assertPathWithin(targetPath, roots);
        } catch {
          sendJson(res, 403, { error: "Forbidden media path" });
          return;
        }

        const contentType = mimeForFile(resolvedPath, fallbackMime);
        streamFileWithRange(req, res, resolvedPath, contentType);
        return;
      }

      // GET|HEAD /api/local/cover/:id
      const coverGetMatch = pathname.match(/^\/api\/local\/cover\/([^/]+)$/);
      if (coverGetMatch && (method === "GET" || method === "HEAD")) {
        const id = decodeSegment(coverGetMatch[1]);
        if (!id) {
          sendJson(res, 400, { error: "Invalid item ID" });
          return;
        }
        const item = store.getItem(id);
        if (!item || !item.cover_path) {
          sendJson(res, 404, { error: "Cover not found" });
          return;
        }

        let resolvedCover;
        try {
          resolvedCover = assertPathWithin(item.cover_path, allowedCoverRoots);
        } catch {
          sendJson(res, 403, { error: "Forbidden cover path" });
          return;
        }

        let stats;
        try {
          stats = statSync(resolvedCover);
        } catch {
          sendJson(res, 404, { error: "Cover file not found" });
          return;
        }
        if (!stats.isFile()) {
          sendJson(res, 404, { error: "Cover path is not a file" });
          return;
        }

        const buf = readFileSync(resolvedCover);
        res.writeHead(200, {
          "Content-Type": mimeForFile(resolvedCover, "image/jpeg"),
          "Content-Length": String(buf.byteLength),
          "Cache-Control": "no-cache",
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        res.end(buf);
        return;
      }

      // Item action routes: /api/local/items/:id/<action>
      const itemActionMatch = pathname.match(
        /^\/api\/local\/items\/([^/]+)\/([a-z-]+)$/,
      );
      if (itemActionMatch && method === "POST") {
        const id = decodeSegment(itemActionMatch[1]);
        const action = itemActionMatch[2];
        if (!id) {
          sendJson(res, 400, { error: "Invalid item ID" });
          return;
        }
        const item = store.getItem(id);
        if (!item) {
          sendJson(res, 404, { error: "Item not found" });
          return;
        }

        if (action === "open-folder") {
          if (!item.local_path) {
            sendJson(res, 400, { error: "Item has no local file" });
            return;
          }
          const mediaRoots = getAllowedMediaRoots();
          let resolved;
          try {
            resolved = assertPathWithin(item.local_path, mediaRoots);
          } catch {
            sendJson(res, 403, { error: "Forbidden local path" });
            return;
          }
          await openInExplorerImpl(resolved, mediaRoots);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (action === "open-external") {
          const mediaRoots = getAllowedMediaRoots();
          if (item.kind === "link") {
            if (!item.url) {
              sendJson(res, 400, { error: "Link item has empty URL" });
              return;
            }
            let parsedUrl;
            try {
              parsedUrl = new URL(String(item.url).trim());
            } catch {
              sendJson(res, 400, { error: "Invalid link URL" });
              return;
            }
            if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
              sendJson(res, 400, {
                error: `Unsupported or dangerous protocol: ${parsedUrl.protocol}`,
              });
              return;
            }
            try {
              await openExternalImpl(parsedUrl.href, mediaRoots);
            } catch (err) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (!item.local_path) {
            sendJson(res, 400, { error: "Item has no local file" });
            return;
          }
          let resolved;
          try {
            resolved = assertPathWithin(item.local_path, mediaRoots);
          } catch {
            sendJson(res, 403, { error: "Forbidden local path" });
            return;
          }
          await openExternalImpl(resolved, mediaRoots);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (action === "copy-image") {
          if (!item.local_path) {
            sendJson(res, 400, { error: "Item has no local image file" });
            return;
          }
          const mediaRoots = getAllowedMediaRoots();
          let resolved;
          try {
            resolved = assertPathWithin(item.local_path, mediaRoots);
          } catch {
            sendJson(res, 403, { error: "Forbidden image path" });
            return;
          }
          await copyImageImpl(resolved, mediaRoots);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (action === "retry-enrich") {
          const pending =
            store.updateEnrichment(item.id, {
              enrich_status: "pending",
              enrich_error: "",
            }) || item;
          broadcast("item:updated", { item: pending });
          if (enricher && typeof enricher.enqueue === "function") {
            void enricher.enqueue(pending);
          }
          sendJson(res, 202, { ok: true, item: pending });
          return;
        }

        if (action === "cover") {
          const { imageBuf, ext } = await parseUploadedCover(req);
          ensureDirs(allowedCoverRoots);
          const safeId = sanitizeFilename(item.id, "cover");
          const destPath = assertPathWithin(
            path.join(config.coversDir, `${safeId}-custom${ext}`),
            allowedCoverRoots,
          );

          if (item.cover_path && item.cover_path !== destPath) {
            try {
              const oldCover = assertPathWithin(
                item.cover_path,
                allowedCoverRoots,
              );
              if (oldCover !== destPath) {
                rmSync(oldCover, { force: true });
              }
            } catch {
              // ignore old cover outside coversDir
            }
          }

          writeFileSync(destPath, imageBuf);
          const updated = store.updateCover(item.id, destPath);
          broadcast("item:updated", { item: updated });
          sendJson(res, 200, { ok: true, item: updated });
          return;
        }
      }

      // DELETE /api/local/items/:id?deleteFile=1
      const deleteMatch = pathname.match(/^\/api\/local\/items\/([^/]+)$/);
      if (deleteMatch && method === "DELETE") {
        const id = decodeSegment(deleteMatch[1]);
        if (!id) {
          sendJson(res, 400, { error: "Invalid item ID" });
          return;
        }
        const item = store.getItem(id);
        if (!item) {
          sendJson(res, 404, { error: "Item not found" });
          return;
        }

        const deleteFileParam = searchParams.get("deleteFile");
        const shouldDeleteFile =
          deleteFileParam === "1" || deleteFileParam === "true";

        if (shouldDeleteFile && item.local_path) {
          const mediaRoots = getAllowedMediaRoots();
          let resolvedLocal;
          try {
            resolvedLocal = assertPathWithin(item.local_path, mediaRoots);
          } catch {
            sendJson(res, 403, { error: "Forbidden local path" });
            return;
          }
          await moveToRecycleBinImpl(resolvedLocal, mediaRoots);
        }

        if (item.cover_path) {
          try {
            const safeCover = assertPathWithin(
              item.cover_path,
              allowedCoverRoots,
            );
            rmSync(safeCover, { force: true });
          } catch {
            // ignore cover outside coversDir
          }
        }

        if (item.preview_path) {
          try {
            const safePreview = assertPathWithin(
              item.preview_path,
              allowedPreviewRoots,
            );
            rmSync(safePreview, { force: true });
          } catch {
            // ignore preview outside previewsDir
          }
        }

        store.deleteItem(item.id);
        broadcast("item:deleted", { id: item.id });
        sendJson(res, 200, {
          ok: true,
          id: item.id,
          deletedFile: Boolean(shouldDeleteFile && item.local_path),
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      if (method === "GET" || method === "HEAD") {
        serveStaticUi(req, res, pathname);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      const statusCode =
        typeof err?.statusCode === "number" && err.statusCode >= 400
          ? err.statusCode
          : 500;
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        res.destroy();
      }
    }
  });

  async function listen(
    port = config?.port ?? DEFAULT_PORT,
    host = DEFAULT_HOST,
  ) {
    const normalizedHost = String(host || DEFAULT_HOST).trim().toLowerCase();
    if (!ALLOWED_LOOPBACK_HOSTS.has(normalizedHost)) {
      throw new Error(
        `Desktop server must bind strictly to 127.0.0.1 loopback (got ${host})`,
      );
    }

    const bindPort = Number.isInteger(Number(port)) && Number(port) >= 0
      ? Number(port)
      : DEFAULT_PORT;

    return await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        resolve({
          port: typeof addr === "object" && addr ? addr.port : bindPort,
          host: typeof addr === "object" && addr ? addr.address : normalizedHost,
          address: typeof addr === "object" && addr ? addr.address : normalizedHost,
        });
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(bindPort, normalizedHost);
    });
  }

  async function close() {
    clearInterval(heartbeatTimer);
    for (const clientRes of sseClients) {
      try {
        clientRes.end();
      } catch {
        // ignore SSE close errors
      }
    }
    sseClients.clear();

    if (!server.listening) {
      return;
    }

    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }

    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    server,
    broadcast,
    listen,
    close,
  };
}
