import { createHash } from "node:crypto";
import {
  copyFileSync,
  openSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open as openFsFile, readFile as readFsFile, stat as statFsFile } from "node:fs/promises";
import path from "node:path";

import {
  allocateUniquePath,
  assertPathWithin,
  ensureDirs,
  sanitizeFilename,
} from "./files.js";

const MAX_DIRECT_BYTES = 15 * 1024 * 1024; // 15 MiB (15728640)
const MAX_UPLOAD_BYTES = 262144000; // 250 MB (250 * 1024 * 1024)
const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (8388608)
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 60_000;

const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".log": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".epub": "application/epub+zip",
  ".apk": "application/vnd.android.package-archive",
};

function mimeFromFilename(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function inferKindFromMime(mimeType) {
  const normalized = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (normalized.startsWith("image/")) {
    return "image";
  }
  if (normalized.startsWith("video/")) {
    return "video";
  }
  return "file";
}

function createHttpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  return err;
}

async function parseErrorResponse(res, fallbackMessage) {
  let detail = "";
  try {
    const raw = await res.text();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error.trim();
      }
    }
  } catch {
    // ignore non-JSON error body
  }
  return createHttpError(detail || `${fallbackMessage} (HTTP ${res.status})`, res.status);
}

function isRetryableStatus(status) {
  return (
    status === 408 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 504
  );
}

function sleepWithSignal(ms, signal) {
  if (!ms || ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(createHttpError("操作已取消", 499));
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createHttpError("操作已取消", 499));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(createHttpError("操作已取消", 499));
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function retryOperation(fn, { maxRetries = 3, retryDelayMs = 300, signal } = {}) {
  const retries = Math.max(0, Number(maxRetries) || 0);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw createHttpError("操作已取消", 499);
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (signal?.aborted || err?.name === "AbortError") {
        throw err;
      }
      const status = typeof err?.status === "number" ? err.status : null;
      const retryable = status === null ? true : isRetryableStatus(status);
      if (!retryable || attempt >= retries) {
        throw err;
      }
      const delay = retryDelayMs > 0 ? retryDelayMs * 2 ** attempt : 0;
      await sleepWithSignal(delay, signal);
    }
  }
  throw lastError;
}

async function readFileSlice(fileHandle, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fileHandle.read(
      buf,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead <= 0) {
      break;
    }
    totalRead += bytesRead;
  }
  if (totalRead !== length) {
    throw createHttpError(
      `Unexpected EOF reading file slice at offset ${offset}: expected ${length}, got ${totalRead}`,
      500,
    );
  }
  return buf;
}

function extFromMime(mimeType, fallbackExt = "") {
  const normalized = String(mimeType || "").split(";")[0].trim().toLowerCase();
  switch (normalized) {
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    case "video/x-matroska":
      return ".mkv";
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/heic":
      return ".heic";
    case "image/heif":
      return ".heif";
    default:
      return fallbackExt;
  }
}

function normalizeCloudItem(raw) {
  const chunks = Array.isArray(raw.chunks)
    ? raw.chunks
        .map((c) => ({
          index: Number(c.index ?? c.chunk_index ?? 0),
          byteLength: Number(c.byteLength ?? c.byte_length ?? 0),
          sha256: String(c.sha256 ?? "").trim().toLowerCase(),
        }))
        .sort((a, b) => a.index - b.index)
    : [];

  return {
    id: String(raw.id),
    kind: String(raw.kind),
    platform: String(raw.platform ?? ""),
    title: String(raw.title ?? ""),
    textContent: String(raw.textContent ?? raw.text_content ?? ""),
    url: String(raw.url ?? ""),
    filename: String(raw.filename ?? ""),
    mimeType: String(raw.mimeType ?? raw.mime_type ?? ""),
    totalBytes: Number(raw.totalBytes ?? raw.total_bytes ?? 0),
    chunkSize: Number(raw.chunkSize ?? raw.chunk_size ?? 0),
    totalChunks: Number(raw.totalChunks ?? raw.total_chunks ?? chunks.length),
    hasCoverChunk: Boolean(raw.hasCoverChunk ?? raw.has_cover_chunk),
    coverMime: String(raw.coverMime ?? raw.cover_mime ?? ""),
    createdAt: Number(raw.createdAt ?? raw.created_at ?? Date.now()),
    chunks,
  };
}

function moveFileWithCrossDeviceFallback(srcPath, destPath) {
  try {
    renameSync(srcPath, destPath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      try {
        copyFileSync(srcPath, destPath);
        unlinkSync(srcPath);
      } catch (copyErr) {
        rmSync(destPath, { force: true });
        throw copyErr;
      }
    } else {
      throw err;
    }
  }
}

/**
 * Creates the background polling & SHA-256-verified chunk sync engine.
 *
 * @param {{
 *   config: ReturnType<import('./config.js').loadDesktopConfig>,
 *   store: ReturnType<import('./db.js').openLocalDb>,
 *   onItemSynced?: (item: object) => void | Promise<void>,
 *   onStatusChange?: (status: object) => void,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createSyncEngine({
  config,
  store,
  onItemSynced,
  onStatusChange,
  fetchImpl,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  transferTimeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS,
}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  let running = false;
  let polling = false;
  let pollTimer = null;

  async function fetchWithTimeout(url, init = {}, timeoutMs = requestTimeoutMs) {
    const callerSignal = init?.signal;
    if (callerSignal?.aborted) {
      throw createHttpError("操作已取消", 499);
    }

    const effectiveTimeout =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener?.("abort", onCallerAbort, { once: true });

    let timer = null;
    if (effectiveTimeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeout);
      timer.unref?.();
    }

    try {
      return await fetchFn(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (timedOut) {
        throw createHttpError("请求云端超时，请检查网络连接或代理设置", 504);
      }
      if (callerSignal?.aborted) {
        const abortErr = createHttpError("操作已取消", 499);
        abortErr.name = "AbortError";
        throw abortErr;
      }
      throw err;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      callerSignal?.removeEventListener?.("abort", onCallerAbort);
    }
  }

  const status = {
    running: false,
    polling: false,
    configured: Boolean(config?.apiUrl && config?.apiToken),
    lastSyncAt: null,
    lastSuccessAt: null,
    lastError: null,
    syncedCount: 0,
    pendingCount: 0,
    usedBytes: 0,
    quotaBytes: 0,
  };

  function getStatus() {
    return { ...status };
  }

  function emitStatus() {
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange(getStatus());
      } catch {
        // Status listener errors must never disrupt sync lifecycle
      }
    }
  }

  function authHeaders() {
    return {
      authorization: `Bearer ${config.apiToken}`,
    };
  }

  async function ackCloudItem(apiUrl, id) {
    const res = await fetchWithTimeout(
      `${apiUrl}/api/items/${encodeURIComponent(id)}/ack`,
      {
        method: "POST",
        headers: authHeaders(),
      },
      requestTimeoutMs,
    );
    if (!res.ok) {
      throw new Error(`ACK failed for ${id}: HTTP ${res.status}`);
    }
  }

  async function downloadVerifiedMedia(apiUrl, item, tmpDir) {
    const expectedCount =
      item.totalChunks > 0 ? item.totalChunks : item.chunks.length;
    if (expectedCount <= 0 || item.chunks.length !== expectedCount) {
      throw new Error(`Incomplete chunk metadata for ${item.id}`);
    }

    const partFilename = `${sanitizeFilename(item.id, "item")}.part`;
    const partPath = assertPathWithin(path.join(tmpDir, partFilename), [tmpDir]);
    rmSync(partPath, { force: true });

    let fd = null;
    try {
      fd = openSync(partPath, "w");
      for (let i = 0; i < item.chunks.length; i += 1) {
        const chunk = item.chunks[i];
        if (chunk.index !== i) {
          throw new Error(`Unexpected chunk index ${chunk.index} (expected ${i})`);
        }
        if (!chunk.sha256) {
          throw new Error(`Missing expected SHA-256 for chunk ${chunk.index}`);
        }

        const chunkRes = await fetchWithTimeout(
          `${apiUrl}/api/items/${encodeURIComponent(item.id)}/chunks/${chunk.index}`,
          { headers: authHeaders() },
          transferTimeoutMs,
        );
        if (!chunkRes.ok) {
          throw new Error(
            `Chunk ${chunk.index} download failed: HTTP ${chunkRes.status}`,
          );
        }

        const buf = Buffer.from(await chunkRes.arrayBuffer());
        if (chunk.byteLength > 0 && buf.byteLength !== chunk.byteLength) {
          throw new Error(
            `Chunk ${chunk.index} length mismatch: expected ${chunk.byteLength}, got ${buf.byteLength}`,
          );
        }

        const actualSha = createHash("sha256").update(buf).digest("hex");
        if (actualSha !== chunk.sha256) {
          throw new Error(
            `Chunk ${chunk.index} SHA-256 mismatch: expected ${chunk.sha256}, got ${actualSha}`,
          );
        }

        let offset = 0;
        while (offset < buf.byteLength) {
          offset += writeSync(fd, buf, offset, buf.byteLength - offset);
        }
      }

      closeSync(fd);
      fd = null;

      const targetDir =
        item.kind === "video"
          ? config.videosDir
          : item.kind === "file"
            ? config.filesDir || path.join(config.dropDir, "文件")
            : config.imagesDir;
      const defaultExt =
        item.kind === "file"
          ? ""
          : extFromMime(item.mimeType, item.kind === "video" ? ".mp4" : ".jpg");
      let rawName = item.filename || item.title || `${item.id}${defaultExt}`;
      if (!path.extname(rawName) && defaultExt) {
        rawName = `${rawName}${defaultExt}`;
      }

      const destPath = assertPathWithin(
        allocateUniquePath(targetDir, rawName),
        [targetDir],
      );
      moveFileWithCrossDeviceFallback(partPath, destPath);
      const fileSize = statSync(destPath).size;
      return { destPath, fileSize };
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure during cleanup
        }
      }
      rmSync(partPath, { force: true });
      throw err;
    }
  }

  async function downloadCover(apiUrl, item) {
    const res = await fetchWithTimeout(
      `${apiUrl}/api/items/${encodeURIComponent(item.id)}/cover`,
      { headers: authHeaders() },
      transferTimeoutMs,
    );
    if (!res.ok) {
      throw new Error(`Cover download failed for ${item.id}: HTTP ${res.status}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") || item.coverMime;
    const ext = extFromMime(contentType, ".jpg");
    const coverName = `${sanitizeFilename(item.id, "cover")}${ext}`;
    const coverPath = assertPathWithin(
      path.join(config.coversDir, coverName),
      [config.coversDir],
    );
    writeFileSync(coverPath, bytes);
    return coverPath;
  }

  async function syncOnce() {
    if (running) {
      return { ok: true, skipped: true };
    }

    const apiUrl = String(config?.apiUrl || "").trim().replace(/\/+$/, "");
    const apiToken = String(config?.apiToken || "").trim();
    status.configured = Boolean(apiUrl && apiToken);

    if (!apiUrl || !apiToken) {
      emitStatus();
      return { ok: false, reason: "unconfigured" };
    }

    running = true;
    const tmpDir = path.join(config.dataDir, "tmp");
    const synced = [];
    const failed = [];
    const skippedExisting = [];

    try {
      status.running = true;
      status.lastSyncAt = Date.now();
      emitStatus();

      ensureDirs([
        config.dropDir,
        config.videosDir,
        config.imagesDir,
        config.filesDir || path.join(config.dropDir, "文件"),
        config.dataDir,
        config.coversDir,
        config.previewsDir,
        config.logsDir,
        tmpDir,
      ]);

      const queueRes = await fetchWithTimeout(
        `${apiUrl}/api/queue?direction=phone_to_pc`,
        { headers: authHeaders() },
        requestTimeoutMs,
      );
      if (!queueRes.ok) {
        throw new Error(`Queue fetch failed: HTTP ${queueRes.status}`);
      }

      const queueData = await queueRes.json();
      const rawItems = Array.isArray(queueData?.items) ? queueData.items : [];
      if (typeof queueData?.pendingCount === "number") {
        status.pendingCount = queueData.pendingCount;
      }
      if (typeof queueData?.usedBytes === "number") {
        status.usedBytes = queueData.usedBytes;
      }
      if (typeof queueData?.quotaBytes === "number") {
        status.quotaBytes = queueData.quotaBytes;
      }

      for (const rawItem of rawItems) {
        const item = normalizeCloudItem(rawItem);

        const existing = store.getItem(item.id);
        if (existing) {
          try {
            await ackCloudItem(apiUrl, item.id);
            skippedExisting.push(item.id);
          } catch (ackErr) {
            failed.push({ id: item.id, error: ackErr.message });
          }
          continue;
        }

        let localPath = "";
        let fileSize = item.totalBytes;
        let coverPath = "";

        try {
          if (item.hasCoverChunk) {
            coverPath = await downloadCover(apiUrl, item);
          }

          if (
            item.kind === "video" ||
            item.kind === "image" ||
            item.kind === "file"
          ) {
            const mediaResult = await downloadVerifiedMedia(apiUrl, item, tmpDir);
            localPath = mediaResult.destPath;
            fileSize = mediaResult.fileSize;
          }

          let saved;
          try {
            saved = store.upsertItem({
              id: item.id,
              kind: item.kind,
              platform: item.platform,
              title: item.title,
              summary: "",
              author: "",
              url: item.url,
              text_content: item.textContent,
              original_filename: item.filename,
              local_path: localPath,
              cover_path: coverPath,
              preview_path: "",
              mime_type: item.mimeType,
              file_size: fileSize,
              duration_sec: 0,
              width: 0,
              height: 0,
              enrich_status:
                item.kind === "text" || item.kind === "file" ? "done" : "pending",
              enrich_error: "",
              created_at: item.createdAt,
              synced_at: Date.now(),
            });
          } catch (dbErr) {
            if (localPath) {
              rmSync(localPath, { force: true });
            }
            throw dbErr;
          }

          await ackCloudItem(apiUrl, item.id);
          status.syncedCount += 1;
          synced.push(saved);

          if (typeof onItemSynced === "function") {
            try {
              await onItemSynced(saved);
            } catch {
              // Listener errors must not roll back a completed sync + ACK
            }
          }
        } catch (itemErr) {
          failed.push({
            id: item.id,
            error: itemErr instanceof Error ? itemErr.message : String(itemErr),
          });
        }
      }

      status.lastSuccessAt = Date.now();
      status.lastError = failed.length > 0 ? failed[0].error : null;
      return {
        ok: true,
        synced,
        failed,
        skippedExisting,
      };
    } catch (err) {
      status.lastError = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: status.lastError,
        synced,
        failed,
      };
    } finally {
      running = false;
      status.running = false;
      emitStatus();
    }
  }

  function start() {
    if (polling) {
      return;
    }
    polling = true;
    status.polling = true;
    emitStatus();

    const intervalMs =
      Number.isFinite(config?.pollIntervalMs) && config.pollIntervalMs > 0
        ? config.pollIntervalMs
        : 5000;

    void syncOnce();
    pollTimer = setInterval(() => {
      void syncOnce();
    }, intervalMs);
  }

  function stop() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    polling = false;
    status.polling = false;
    emitStatus();
  }

  function getConfiguredEndpoint() {
    const apiUrl = String(config?.apiUrl || "").trim().replace(/\/+$/, "");
    const apiToken = String(config?.apiToken || "").trim();
    status.configured = Boolean(apiUrl && apiToken);
    return { apiUrl, apiToken };
  }

  /**
   * Sends text, link, or a local file/buffer (<=15 MiB multipart, >15 MiB..250 MB 8 MiB chunked)
   * to the phone outbox (`direction: "pc_to_phone"`).
   *
   * @param {{
   *   text?: string,
   *   url?: string,
   *   title?: string,
   *   filePath?: string,
   *   fileName?: string,
   *   mimeType?: string,
   *   bytes?: Uint8Array | Buffer | ArrayBuffer,
   *   onProgress?: (progress: {
   *     phase: string,
   *     chunkIndex: number,
   *     totalChunks: number,
   *     uploadedBytes: number,
   *     totalBytes: number,
   *     percent: number,
   *   }) => void,
   *   maxRetries?: number,
   *   retryDelayMs?: number,
   *   signal?: AbortSignal,
   * }} [payload]
   */
  async function sendToPhone(payload = {}) {
    const {
      text,
      url,
      title,
      filePath,
      fileName,
      mimeType,
      bytes,
      onProgress,
      maxRetries = 3,
      retryDelayMs = 300,
      signal,
    } = payload || {};

    const hasBytes = bytes !== undefined && bytes !== null;
    const hasFilePath = typeof filePath === "string" && filePath.trim() !== "";

    if (hasBytes || hasFilePath) {
      let sourceBuf = null;
      let totalBytes = 0;
      let resolvedName = "";

      if (hasBytes) {
        if (Buffer.isBuffer(bytes)) {
          sourceBuf = bytes;
        } else if (ArrayBuffer.isView(bytes)) {
          sourceBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        } else if (bytes instanceof ArrayBuffer) {
          sourceBuf = Buffer.from(bytes);
        } else {
          sourceBuf = Buffer.from(bytes);
        }
        totalBytes = sourceBuf.byteLength;
        resolvedName = sanitizeFilename(fileName || "upload.bin", "upload.bin");
      } else {
        let stats;
        try {
          stats = await statFsFile(filePath);
        } catch {
          throw createHttpError("本地文件不存在或无法读取", 404);
        }
        if (!stats.isFile()) {
          throw createHttpError("目标路径不是有效文件", 400);
        }
        totalBytes = stats.size;
        resolvedName = sanitizeFilename(
          fileName || path.basename(filePath) || "upload.bin",
          "upload.bin",
        );
      }

      if (totalBytes <= 0) {
        throw createHttpError("文件为空，无法发送", 400);
      }
      if (totalBytes > MAX_UPLOAD_BYTES) {
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        throw createHttpError(
          `文件超过 250 MB 上限（当前 ${mb} MB），已本地拦截发送`,
          413,
        );
      }

      const { apiUrl, apiToken } = getConfiguredEndpoint();
      if (!apiUrl || !apiToken) {
        throw createHttpError("尚未配置云端服务地址或访问口令", 400);
      }

      const explicitMime =
        typeof mimeType === "string" && mimeType.trim()
          ? mimeType.split(";")[0].trim().toLowerCase()
          : "";
      const resolvedMime = explicitMime || mimeFromFilename(resolvedName);
      const kind = inferKindFromMime(resolvedMime);

      if (totalBytes <= MAX_DIRECT_BYTES) {
        const directBuf = sourceBuf || (await readFsFile(filePath));
        if (typeof onProgress === "function") {
          onProgress({
            phase: "uploading",
            chunkIndex: 0,
            totalChunks: 1,
            uploadedBytes: 0,
            totalBytes,
            percent: 15,
          });
        }

        const json = await retryOperation(
          async () => {
            const form = new FormData();
            form.append("direction", "pc_to_phone");
            form.append("kind", kind);
            if (typeof title === "string" && title.trim()) {
              form.append("title", title.trim());
            }
            form.append(
              "file",
              new Blob([directBuf], { type: resolvedMime }),
              resolvedName,
            );

            const res = await fetchWithTimeout(
              `${apiUrl}/api/items`,
              {
                method: "POST",
                headers: { authorization: `Bearer ${apiToken}` },
                body: form,
                signal,
              },
              transferTimeoutMs,
            );
            if (!res.ok) {
              throw await parseErrorResponse(res, "发送文件失败");
            }
            return await res.json();
          },
          { maxRetries, retryDelayMs, signal },
        );
        if (typeof onProgress === "function") {
          onProgress({
            phase: "complete",
            chunkIndex: 0,
            totalChunks: 1,
            uploadedBytes: totalBytes,
            totalBytes,
            percent: 100,
          });
        }
        return json.item;
      }

      const initBody = {
        mode: "chunked",
        direction: "pc_to_phone",
        kind,
        filename: resolvedName,
        mimeType: resolvedMime,
        totalBytes,
        chunkSize: UPLOAD_CHUNK_SIZE,
      };
      if (typeof title === "string" && title.trim()) {
        initBody.title = title.trim();
      }

      const initRes = await fetchWithTimeout(
        `${apiUrl}/api/items`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(initBody),
          signal,
        },
        requestTimeoutMs,
      );
      if (!initRes.ok) {
        throw await parseErrorResponse(initRes, "初始化分片上传失败");
      }
      const initJson = await initRes.json();
      const itemId = initJson?.item?.id;
      if (!itemId) {
        throw createHttpError("云端未返回有效的上传条目 ID", 502);
      }

      const effectiveChunkSize =
        Number(initJson.chunkSize) > 0
          ? Math.min(Number(initJson.chunkSize), UPLOAD_CHUNK_SIZE)
          : UPLOAD_CHUNK_SIZE;
      const totalChunks =
        Number(initJson.totalChunks) > 0
          ? Number(initJson.totalChunks)
          : Math.ceil(totalBytes / effectiveChunkSize);

      const emitProgress = (phase, chunkIndex, uploadedBytes, percentOverride) => {
        if (typeof onProgress !== "function") {
          return;
        }
        const percent =
          typeof percentOverride === "number"
            ? percentOverride
            : Math.min(99, Math.round((uploadedBytes / totalBytes) * 100));
        onProgress({
          phase,
          chunkIndex,
          totalChunks,
          uploadedBytes,
          totalBytes,
          percent,
        });
      };

      emitProgress("init", 0, 0, 0);

      let uploadedBytes = 0;
      let fileHandle = null;
      try {
        if (!sourceBuf) {
          fileHandle = await openFsFile(filePath, "r");
        }

        for (let i = 0; i < totalChunks; i += 1) {
          const start = i * effectiveChunkSize;
          const end = Math.min(start + effectiveChunkSize, totalBytes);
          const sliceLen = end - start;
          const chunkBuf = sourceBuf
            ? sourceBuf.subarray(start, end)
            : await readFileSlice(fileHandle, start, sliceLen);

          const sha256 = createHash("sha256").update(chunkBuf).digest("hex");
          emitProgress("uploading", i, uploadedBytes);

          await retryOperation(
            async () => {
              const putRes = await fetchWithTimeout(
                `${apiUrl}/api/items/${encodeURIComponent(itemId)}/chunks/${i}`,
                {
                  method: "PUT",
                  headers: {
                    authorization: `Bearer ${apiToken}`,
                    "content-type": "application/octet-stream",
                    "x-chunk-sha256": sha256,
                  },
                  body: chunkBuf,
                  signal,
                },
                transferTimeoutMs,
              );
              if (!putRes.ok) {
                throw await parseErrorResponse(
                  putRes,
                  `分片 ${i + 1}/${totalChunks} 上传失败`,
                );
              }
            },
            { maxRetries, retryDelayMs, signal },
          );

          uploadedBytes += sliceLen;
          emitProgress("uploading", i, uploadedBytes);
        }
      } finally {
        if (fileHandle !== null) {
          await fileHandle.close().catch(() => {});
        }
      }

      emitProgress("completing", Math.max(0, totalChunks - 1), uploadedBytes, 99);

      const completedItem = await retryOperation(
        async () => {
          const completeRes = await fetchWithTimeout(
            `${apiUrl}/api/items/${encodeURIComponent(itemId)}/complete`,
            {
              method: "POST",
              headers: { authorization: `Bearer ${apiToken}` },
              signal,
            },
            requestTimeoutMs,
          );
          if (!completeRes.ok) {
            throw await parseErrorResponse(completeRes, "完成分片合并失败");
          }
          const json = await completeRes.json();
          return json.item;
        },
        { maxRetries, retryDelayMs, signal },
      );

      emitProgress("complete", Math.max(0, totalChunks - 1), totalBytes, 100);
      return completedItem;
    }

    const cleanText = typeof text === "string" ? text.trim() : "";
    const cleanUrl = typeof url === "string" ? url.trim() : "";
    if (!cleanText && !cleanUrl) {
      throw createHttpError("请输入文字、链接或选择文件", 400);
    }

    const { apiUrl, apiToken } = getConfiguredEndpoint();
    if (!apiUrl || !apiToken) {
      throw createHttpError("尚未配置云端服务地址或访问口令", 400);
    }

    const jsonBody = { direction: "pc_to_phone" };
    if (cleanText) jsonBody.text = cleanText;
    if (cleanUrl) jsonBody.url = cleanUrl;
    if (typeof title === "string" && title.trim()) {
      jsonBody.title = title.trim();
    }

    const res = await fetchWithTimeout(
      `${apiUrl}/api/items`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(jsonBody),
        signal,
      },
      requestTimeoutMs,
    );
    if (!res.ok) {
      throw await parseErrorResponse(res, "发送文字/链接失败");
    }
    const json = await res.json();
    return json.item;
  }

  /**
   * Fetches recent PC-to-phone outbox items (`GET /api/recent?direction=pc_to_phone`).
   * Gracefully returns `[]` when `apiUrl` / `apiToken` is unconfigured.
   */
  async function listOutbox() {
    const { apiUrl, apiToken } = getConfiguredEndpoint();
    if (!apiUrl || !apiToken) {
      return [];
    }
    const res = await fetchWithTimeout(
      `${apiUrl}/api/recent?direction=pc_to_phone`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${apiToken}` },
      },
      requestTimeoutMs,
    );
    if (!res.ok) {
      throw await parseErrorResponse(res, "获取发件箱失败");
    }
    const json = await res.json();
    return Array.isArray(json?.items) ? json.items : [];
  }

  /**
   * Cancels/deletes an item in the cloud outbox (`DELETE /api/items/:id`).
   *
   * @param {string} id
   */
  async function cancelOutbox(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) {
      throw createHttpError("缺少条目 ID", 400);
    }
    const { apiUrl, apiToken } = getConfiguredEndpoint();
    if (!apiUrl || !apiToken) {
      throw createHttpError("尚未配置云端服务地址或访问口令", 400);
    }
    const res = await fetchWithTimeout(
      `${apiUrl}/api/items/${encodeURIComponent(cleanId)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${apiToken}` },
      },
      requestTimeoutMs,
    );
    if (!res.ok) {
      throw await parseErrorResponse(res, "撤回条目失败");
    }
    return await res.json();
  }

  return {
    syncOnce,
    start,
    stop,
    getStatus,
    sendToPhone,
    listOutbox,
    cancelOutbox,
  };
}
