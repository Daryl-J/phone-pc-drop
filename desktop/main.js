import path from "node:path";

import { loadDesktopConfig } from "./config.js";
import { openLocalDb } from "./db.js";
import { createEnricher } from "./enricher.js";
import { ensureDirs } from "./files.js";
import { sendWindowsToast } from "./media.js";
import { createDesktopServer } from "./server.js";
import { createSyncEngine } from "./sync.js";

function formatToastBody(item) {
  if (!item) return "已收到新同步条目";
  if (item.kind === "video") {
    return `已无损保存视频：${item.original_filename || item.title || "视频"}`;
  }
  if (item.kind === "image") {
    return `已无损保存原图：${item.original_filename || item.title || "图片"}`;
  }
  if (item.kind === "link") {
    return `已收藏链接：${item.title || item.url || "平台链接"}`;
  }
  const previewText = String(item.text_content || item.title || "").trim();
  return previewText
    ? `已接收便签：${previewText.slice(0, 64)}`
    : "已接收文本便签";
}

/**
 * Starts the Desktop Drop local daemon (SQLite + enricher + 5s sync polling + loopback HTTP/SSE server).
 *
 * @param {Record<string, unknown>} [overrides]
 */
export async function startDesktopDaemon(overrides = {}) {
  const config = loadDesktopConfig(overrides);

  ensureDirs([
    config.dropDir,
    config.videosDir,
    config.imagesDir,
    config.filesDir,
    config.dataDir,
    config.coversDir,
    config.previewsDir,
    config.logsDir,
  ]);

  const store = openLocalDb(config.dbPath);

  let serverHandle = null;

  const enricher = createEnricher({
    config,
    store,
    onUpdated(updatedItem) {
      serverHandle?.broadcast("item:updated", { item: updatedItem });
    },
  });

  const syncEngine = createSyncEngine({
    config,
    store,
    onItemSynced(item) {
      serverHandle?.broadcast("item:added", { item });
      void enricher.enqueue(item);
      sendWindowsToast("桌面直传 · 已接收新内容", formatToastBody(item));
    },
    onStatusChange(status) {
      serverHandle?.broadcast("sync:status", { status });
    },
  });

  serverHandle = createDesktopServer({
    config,
    store,
    syncEngine,
    enricher,
  });

  let bound;
  try {
    bound = await serverHandle.listen(config.port, "127.0.0.1");
  } catch (err) {
    await serverHandle.close();
    store.close();
    throw err;
  }

  // Resume pending enrichments from previous runs
  const pendingItems = store
    .listItems({ limit: 1000 })
    .filter((item) => item.enrich_status === "pending");
  for (const item of pendingItems) {
    void enricher.enqueue(item);
  }

  syncEngine.start();

  let closed = false;
  async function shutdown() {
    if (closed) return;
    closed = true;
    syncEngine.stop();
    await serverHandle.close();
    store.close();
  }

  return {
    config,
    store,
    enricher,
    syncEngine,
    serverHandle,
    bound,
    shutdown,
  };
}

export function normalizeEntryPath(filePath, platform = process.platform) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    return "";
  }
  let cleaned = filePath.trim();
  if (platform === "win32") {
    if (cleaned.startsWith("\\\\?\\UNC\\")) {
      cleaned = `\\\\${cleaned.slice("\\\\?\\UNC\\".length)}`;
    } else if (cleaned.startsWith("\\\\?\\")) {
      cleaned = cleaned.slice("\\\\?\\".length);
    }
  }
  const resolved = path.resolve(cleaned);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isEntryPathMatch(
  argvPath,
  entryFilename,
  platform = process.platform,
) {
  const a = normalizeEntryPath(argvPath, platform);
  const b = normalizeEntryPath(entryFilename, platform);
  return Boolean(a && b && a === b);
}

function isExecutedAsEntry() {
  return isEntryPathMatch(process.argv[1], import.meta.filename);
}

if (isExecutedAsEntry()) {
  try {
    const daemon = await startDesktopDaemon();
    console.log(
      `[desktop-drop] local server listening on http://${daemon.bound.host}:${daemon.bound.port}`,
    );
    console.log(`[desktop-drop] dropDir=${daemon.config.dropDir}`);
    if (!daemon.config.apiToken) {
      console.warn(
        "[desktop-drop] DROP_API_TOKEN is empty; configure .env.local to enable cloud sync.",
      );
    }

    const handleSignal = () => {
      void daemon.shutdown().finally(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      console.log(
        "[desktop-drop] 已有桌面直传服务实例正在运行，当前启动进程已友好退出。",
      );
      process.exit(0);
    }
    console.error("[desktop-drop] Fatal startup error:", err);
    process.exit(1);
  }
}
