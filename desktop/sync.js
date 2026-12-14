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
import path from "node:path";

import {
  allocateUniquePath,
  assertPathWithin,
  ensureDirs,
  sanitizeFilename,
} from "./files.js";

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
}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  let running = false;
  let polling = false;
  let pollTimer = null;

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
    const res = await fetchFn(
      `${apiUrl}/api/items/${encodeURIComponent(id)}/ack`,
      {
        method: "POST",
        headers: authHeaders(),
      },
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

        const chunkRes = await fetchFn(
          `${apiUrl}/api/items/${encodeURIComponent(item.id)}/chunks/${chunk.index}`,
          { headers: authHeaders() },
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
        item.kind === "video" ? config.videosDir : config.imagesDir;
      const defaultExt = extFromMime(
        item.mimeType,
        item.kind === "video" ? ".mp4" : ".jpg",
      );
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
    const res = await fetchFn(
      `${apiUrl}/api/items/${encodeURIComponent(item.id)}/cover`,
      { headers: authHeaders() },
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
        config.dataDir,
        config.coversDir,
        config.previewsDir,
        config.logsDir,
        tmpDir,
      ]);

      const queueRes = await fetchFn(`${apiUrl}/api/queue`, {
        headers: authHeaders(),
      });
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

          if (item.kind === "video" || item.kind === "image") {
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
              enrich_status: item.kind === "text" ? "done" : "pending",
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

  return {
    syncOnce,
    start,
    stop,
    getStatus,
  };
}
