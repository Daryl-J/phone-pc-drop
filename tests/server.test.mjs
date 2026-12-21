import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadDesktopConfig } from "../desktop/config.js";
import { openLocalDb } from "../desktop/db.js";
import { isEntryPathMatch, startDesktopDaemon } from "../desktop/main.js";
import { createDesktopServer } from "../desktop/server.js";

function createTestHarness(overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dd-server-"));
  const dropDir = path.join(root, "Drop");
  const dataDir = path.join(root, "Data");
  const config = loadDesktopConfig({
    envPath: path.join(root, "missing.env"),
    apiUrl: overrides.apiUrl !== undefined ? overrides.apiUrl : "http://127.0.0.1:1",
    apiToken: overrides.apiToken !== undefined ? overrides.apiToken : "test-token",
    dropDir,
    dataDir,
    port: 0,
  });

  mkdirSync(config.dropDir, { recursive: true });
  mkdirSync(config.videosDir, { recursive: true });
  mkdirSync(config.imagesDir, { recursive: true });
  mkdirSync(config.coversDir, { recursive: true });
  mkdirSync(config.previewsDir, { recursive: true });

  const store = openLocalDb(config.dbPath);

  const calls = {
    syncOnce: 0,
    openInExplorer: [],
    openExternal: [],
    copyImageToClipboard: [],
    moveToRecycleBin: [],
    enqueued: [],
  };

  let status = {
    running: false,
    polling: true,
    configured: true,
    lastSyncAt: 1700000000000,
    lastSuccessAt: 1700000000000,
    lastError: null,
    syncedCount: 2,
    pendingCount: 0,
    usedBytes: 1024,
    quotaBytes: 891289600,
  };

  const syncEngine = overrides.syncEngine || {
    getStatus() {
      return { ...status };
    },
    async syncOnce() {
      calls.syncOnce += 1;
      status.lastSyncAt = Date.now();
      return { ok: true, synced: [], failed: [], skippedExisting: [] };
    },
  };

  const enricher = overrides.enricher || {
    enqueue(item) {
      calls.enqueued.push(item.id);
      return Promise.resolve(item);
    },
  };

  const mediaActions = overrides.mediaActions || {
    async openInExplorer(filePath) {
      calls.openInExplorer.push(filePath);
    },
    async openExternal(target) {
      calls.openExternal.push(target);
    },
    async copyImageToClipboard(imagePath) {
      calls.copyImageToClipboard.push(imagePath);
    },
    async moveToRecycleBin(filePath) {
      calls.moveToRecycleBin.push(filePath);
      rmSync(filePath, { force: true });
    },
  };

  const desktopServer = createDesktopServer({
    config,
    store,
    syncEngine,
    mediaActions,
    enricher,
    fetchImpl: overrides.fetchImpl,
  });

  return {
    root,
    config,
    store,
    calls,
    desktopServer,
    async start() {
      const bound = await desktopServer.listen(0, "127.0.0.1");
      return `http://${bound.host}:${bound.port}`;
    },
    async cleanup() {
      await desktopServer.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function readSseUntil(reader, predicate, timeoutMs = 3000) {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const readPromise = reader.read();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timed out waiting for SSE data")), remaining),
    );
    const { value, done } = await Promise.race([readPromise, timeoutPromise]);
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    if (predicate(buffer)) {
      return buffer;
    }
  }
  return buffer;
}

test("isEntryPathMatch handles Windows \\\\?\\ verbatim paths and case differences", () => {
  assert.equal(
    isEntryPathMatch(
      "\\\\?\\E:\\Desktop Drop\\runtime\\desktop\\main.js",
      "E:\\Desktop Drop\\runtime\\desktop\\main.js",
      "win32",
    ),
    true,
  );
  assert.equal(
    isEntryPathMatch(
      "e:\\desktop drop\\runtime\\desktop\\main.js",
      "E:\\Desktop Drop\\runtime\\desktop\\main.js",
      "win32",
    ),
    true,
  );
  assert.equal(
    isEntryPathMatch(
      "\\\\?\\E:\\Desktop Drop\\runtime\\desktop\\other.js",
      "E:\\Desktop Drop\\runtime\\desktop\\main.js",
      "win32",
    ),
    false,
  );
});

test("createDesktopServer binds strictly to 127.0.0.1, rejects 0.0.0.0, and serves /api/local/health & /api/local/items", async () => {
  const h = createTestHarness();
  try {
    await assert.rejects(
      () => h.desktopServer.listen(0, "0.0.0.0"),
      /127\.0\.0\.1|loopback/i,
    );

    const baseUrl = await h.start();

    const healthRes = await fetch(`${baseUrl}/api/local/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.version, "string");
    assert.ok(healthJson.version.length > 0);
    assert.equal(healthJson.cloudConfigured, true);
    assert.equal(typeof healthJson.ffmpegReady, "boolean");
    assert.equal(healthJson.itemCount, 0);
    assert.equal(healthJson.dropDir, h.config.dropDir);
    assert.equal(healthJson.status.syncedCount, 2);

    h.store.upsertItem({
      id: "link-1",
      kind: "link",
      platform: "bilibili",
      title: "Rust 并发实战拆解",
      summary: "深入 Tokio 运行时调度细节",
      author: "极客UP",
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      created_at: 2000,
    });
    h.store.upsertItem({
      id: "vid-1",
      kind: "video",
      title: "demo.mp4",
      original_filename: "demo.mp4",
      local_path: path.join(h.config.videosDir, "demo.mp4"),
      mime_type: "video/mp4",
      file_size: 26,
      created_at: 3000,
    });
    h.store.upsertItem({
      id: "txt-1",
      kind: "text",
      title: "购物清单",
      text_content: "牛奶、咖啡豆、燕麦片",
      created_at: 1000,
    });

    const allRes = await fetch(`${baseUrl}/api/local/items`);
    assert.equal(allRes.status, 200);
    const allJson = await allRes.json();
    assert.equal(allJson.items.length, 3);
    assert.deepEqual(
      allJson.items.map((x) => x.id),
      ["vid-1", "link-1", "txt-1"],
    );

    const kindRes = await fetch(`${baseUrl}/api/local/items?kind=link`);
    const kindJson = await kindRes.json();
    assert.deepEqual(
      kindJson.items.map((x) => x.id),
      ["link-1"],
    );

    const searchRes = await fetch(
      `${baseUrl}/api/local/items?q=${encodeURIComponent("Tokio")}`,
    );
    const searchJson = await searchRes.json();
    assert.deepEqual(
      searchJson.items.map((x) => x.id),
      ["link-1"],
    );

    const healthAfterRes = await fetch(`${baseUrl}/api/local/health`);
    assert.equal(healthAfterRes.status, 200);
    const healthAfterJson = await healthAfterRes.json();
    assert.equal(healthAfterJson.itemCount, 3);
  } finally {
    await h.cleanup();
  }
});

test("GET /api/local/media/:id supports complete RFC 7233 single-range streaming, 416 errors, ?preview=1, and path traversal guard", async () => {
  const h = createTestHarness();
  try {
    const baseUrl = await h.start();

    const videoPath = path.join(h.config.videosDir, "alphabet.mp4");
    writeFileSync(videoPath, "abcdefghijklmnopqrstuvwxyz", "ascii");
    h.store.upsertItem({
      id: "vid-range",
      kind: "video",
      original_filename: "alphabet.mp4",
      local_path: videoPath,
      mime_type: "video/mp4",
      file_size: 26,
      created_at: 4000,
    });

    // Full 200 response
    const fullRes = await fetch(`${baseUrl}/api/local/media/vid-range`);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
    assert.equal(fullRes.headers.get("content-length"), "26");
    assert.equal(fullRes.headers.get("content-type"), "video/mp4");
    assert.equal(await fullRes.text(), "abcdefghijklmnopqrstuvwxyz");

    // Prefix bounded range: bytes=0-9 -> 206 + Content-Range: bytes 0-9/26 + 10 bytes
    const headRangeRes = await fetch(`${baseUrl}/api/local/media/vid-range`, {
      headers: { Range: "bytes=0-9" },
    });
    assert.equal(headRangeRes.status, 206);
    assert.equal(headRangeRes.headers.get("accept-ranges"), "bytes");
    assert.equal(headRangeRes.headers.get("content-range"), "bytes 0-9/26");
    assert.equal(headRangeRes.headers.get("content-length"), "10");
    assert.equal(await headRangeRes.text(), "abcdefghij");

    // Open-ended range: bytes=20- -> 206 + last 6 bytes
    const tailRangeRes = await fetch(`${baseUrl}/api/local/media/vid-range`, {
      headers: { Range: "bytes=20-" },
    });
    assert.equal(tailRangeRes.status, 206);
    assert.equal(tailRangeRes.headers.get("content-range"), "bytes 20-25/26");
    assert.equal(tailRangeRes.headers.get("content-length"), "6");
    assert.equal(await tailRangeRes.text(), "uvwxyz");

    // Suffix range: bytes=-4 -> last 4 bytes
    const suffixRes = await fetch(`${baseUrl}/api/local/media/vid-range`, {
      headers: { Range: "bytes=-4" },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get("content-range"), "bytes 22-25/26");
    assert.equal(suffixRes.headers.get("content-length"), "4");
    assert.equal(await suffixRes.text(), "wxyz");

    // Out-of-bounds range: bytes=999- -> 416 + Content-Range: bytes */26
    const oobRes = await fetch(`${baseUrl}/api/local/media/vid-range`, {
      headers: { Range: "bytes=999-" },
    });
    assert.equal(oobRes.status, 416);
    assert.equal(oobRes.headers.get("content-range"), "bytes */26");
    await oobRes.arrayBuffer();

    // Inverted range: bytes=15-5 -> 416
    const invRes = await fetch(`${baseUrl}/api/local/media/vid-range`, {
      headers: { Range: "bytes=15-5" },
    });
    assert.equal(invRes.status, 416);
    assert.equal(invRes.headers.get("content-range"), "bytes */26");
    await invRes.arrayBuffer();

    // HEIC preview query parameter
    const heicPath = path.join(h.config.imagesDir, "photo.heic");
    const previewPath = path.join(h.config.previewsDir, "img-heic.jpg");
    writeFileSync(heicPath, "RAW-HEIC-BYTES");
    writeFileSync(previewPath, "JPEG-PREVIEW-BYTES");
    h.store.upsertItem({
      id: "img-heic",
      kind: "image",
      original_filename: "photo.heic",
      local_path: heicPath,
      preview_path: previewPath,
      mime_type: "image/heic",
      created_at: 4500,
    });

    const previewRes = await fetch(
      `${baseUrl}/api/local/media/img-heic?preview=1`,
    );
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "image/jpeg");
    assert.equal(await previewRes.text(), "JPEG-PREVIEW-BYTES");

    // Path traversal guard blocks paths outside allowed roots
    const outsideFile = path.join(h.root, "secret.txt");
    writeFileSync(outsideFile, "top-secret");
    h.store.upsertItem({
      id: "evil-1",
      kind: "video",
      local_path: outsideFile,
      created_at: 4600,
    });
    const forbiddenRes = await fetch(`${baseUrl}/api/local/media/evil-1`);
    assert.equal(forbiddenRes.status, 403);
  } finally {
    await h.cleanup();
  }
});

test("GET /api/local/events streams SSE broadcast events and cleans up on disconnect", async () => {
  const h = createTestHarness();
  try {
    const baseUrl = await h.start();

    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/local/events`, {
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(
      sseRes.headers.get("content-type") || "",
      /^text\/event-stream\b/i,
    );

    const reader = sseRes.body.getReader();
    await readSseUntil(reader, (txt) => txt.includes(":"));

    const payloadItem = { id: "sse-1", kind: "text", title: "Hello SSE" };
    h.desktopServer.broadcast("item:added", { item: payloadItem });

    const chunkText = await readSseUntil(
      reader,
      (txt) => txt.includes("event: item:added") && txt.includes('"sse-1"'),
    );
    assert.match(chunkText, /event: item:added/);
    assert.match(chunkText, /data: \{.*"sse-1".*\}/);

    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await h.cleanup();
  }
});

test("POST /api/local/items/:id/cover replaces cover via binary or multipart and GET /api/local/cover/:id serves it", async () => {
  const h = createTestHarness();
  try {
    const baseUrl = await h.start();

    h.store.upsertItem({
      id: "link-cover",
      kind: "link",
      platform: "xiaohongshu",
      title: "手绘插画参考",
      url: "https://www.xiaohongshu.com/explore/123",
      created_at: 5000,
    });

    const missingCoverRes = await fetch(
      `${baseUrl}/api/local/cover/link-cover`,
    );
    assert.equal(missingCoverRes.status, 404);

    // Raw image binary upload
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const uploadRes = await fetch(`${baseUrl}/api/local/items/link-cover/cover`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: pngBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.ok, true);
    assert.ok(
      uploadJson.item.cover_path.endsWith("link-cover-custom.png"),
      `Expected custom png path, got ${uploadJson.item.cover_path}`,
    );

    const fetchedCoverRes = await fetch(
      `${baseUrl}/api/local/cover/link-cover`,
    );
    assert.equal(fetchedCoverRes.status, 200);
    assert.equal(fetchedCoverRes.headers.get("content-type"), "image/png");
    const fetchedBuf = Buffer.from(await fetchedCoverRes.arrayBuffer());
    assert.deepEqual(fetchedBuf, pngBytes);

    // Multipart form-data replacement
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
    const form = new FormData();
    form.append("cover", new Blob([jpgBytes], { type: "image/jpeg" }), "custom.jpg");
    const mpRes = await fetch(`${baseUrl}/api/local/items/link-cover/cover`, {
      method: "POST",
      body: form,
    });
    assert.equal(mpRes.status, 200);
    const mpJson = await mpRes.json();
    assert.ok(mpJson.item.cover_path.endsWith("link-cover-custom.jpg"));

    const fetchedCover2 = await fetch(`${baseUrl}/api/local/cover/link-cover`);
    assert.equal(fetchedCover2.status, 200);
    assert.equal(fetchedCover2.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await fetchedCover2.arrayBuffer()), jpgBytes);

    // Reject non-image upload
    const badTypeRes = await fetch(
      `${baseUrl}/api/local/items/link-cover/cover`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "not-an-image",
      },
    );
    assert.ok(badTypeRes.status === 400 || badTypeRes.status === 415);

    // Reject oversized (>10 MiB) cover upload
    const oversizedBuf = Buffer.alloc(10 * 1024 * 1024 + 1024, 0xaa);
    const oversizedRes = await fetch(
      `${baseUrl}/api/local/items/link-cover/cover`,
      {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: oversizedBuf,
      },
    );
    assert.equal(oversizedRes.status, 413);
  } finally {
    await h.cleanup();
  }
});

test("DELETE /api/local/items/:id handles deleteFile=0, deleteFile=1, cache cleanup, and 404 for missing ID", async () => {
  const h = createTestHarness();
  try {
    const baseUrl = await h.start();

    const missingRes = await fetch(`${baseUrl}/api/local/items/does-not-exist`, {
      method: "DELETE",
    });
    assert.equal(missingRes.status, 404);

    // deleteFile=0 removes DB row and cached cover/preview, but preserves desktop file
    const imgKeepPath = path.join(h.config.imagesDir, "keep-me.jpg");
    const coverKeepPath = path.join(h.config.coversDir, "img-keep.jpg");
    writeFileSync(imgKeepPath, "KEEP-DESKTOP-FILE");
    writeFileSync(coverKeepPath, "TEMP-COVER");

    h.store.upsertItem({
      id: "img-keep",
      kind: "image",
      original_filename: "keep-me.jpg",
      local_path: imgKeepPath,
      cover_path: coverKeepPath,
      created_at: 6000,
    });

    const delKeepRes = await fetch(
      `${baseUrl}/api/local/items/img-keep?deleteFile=0`,
      { method: "DELETE" },
    );
    assert.equal(delKeepRes.status, 200);
    assert.equal(h.store.getItem("img-keep"), null);
    assert.equal(existsSync(imgKeepPath), true);
    assert.equal(readFileSync(imgKeepPath, "utf8"), "KEEP-DESKTOP-FILE");
    assert.equal(existsSync(coverKeepPath), false);
    assert.equal(h.calls.moveToRecycleBin.length, 0);

    // deleteFile=1 calls moveToRecycleBin on desktop file
    const vidTrashPath = path.join(h.config.videosDir, "trash-me.mp4");
    const vidCoverPath = path.join(h.config.coversDir, "vid-trash.jpg");
    writeFileSync(vidTrashPath, "TRASH-VIDEO");
    writeFileSync(vidCoverPath, "TRASH-COVER");

    h.store.upsertItem({
      id: "vid-trash",
      kind: "video",
      original_filename: "trash-me.mp4",
      local_path: vidTrashPath,
      cover_path: vidCoverPath,
      created_at: 7000,
    });

    const delTrashRes = await fetch(
      `${baseUrl}/api/local/items/vid-trash?deleteFile=1`,
      { method: "DELETE" },
    );
    assert.equal(delTrashRes.status, 200);
    assert.equal(h.store.getItem("vid-trash"), null);
    assert.deepEqual(h.calls.moveToRecycleBin, [vidTrashPath]);
    assert.equal(existsSync(vidTrashPath), false);
    assert.equal(existsSync(vidCoverPath), false);
  } finally {
    await h.cleanup();
  }
});

test("Local action endpoints and static UI assets respond correctly", async () => {
  const h = createTestHarness();
  try {
    const baseUrl = await h.start();

    const imgPath = path.join(h.config.imagesDir, "pic.png");
    writeFileSync(imgPath, "PNG-DATA");

    h.store.upsertItem({
      id: "img-act",
      kind: "image",
      local_path: imgPath,
      created_at: 8000,
    });
    h.store.upsertItem({
      id: "link-act",
      kind: "link",
      platform: "douyin",
      url: "https://v.douyin.com/abc/",
      enrich_status: "failed",
      enrich_error: "timeout",
      created_at: 8100,
    });

    const openDropRes = await fetch(`${baseUrl}/api/local/open-drop-dir`, {
      method: "POST",
    });
    assert.equal(openDropRes.status, 200);
    assert.equal(h.calls.openExternal[0], h.config.dropDir);

    const openFolderRes = await fetch(
      `${baseUrl}/api/local/items/img-act/open-folder`,
      { method: "POST" },
    );
    assert.equal(openFolderRes.status, 200);
    assert.equal(h.calls.openInExplorer[0], imgPath);

    const openExtLinkRes = await fetch(
      `${baseUrl}/api/local/items/link-act/open-external`,
      { method: "POST" },
    );
    assert.equal(openExtLinkRes.status, 200);
    assert.equal(h.calls.openExternal[1], "https://v.douyin.com/abc/");

    const copyImgRes = await fetch(
      `${baseUrl}/api/local/items/img-act/copy-image`,
      { method: "POST" },
    );
    assert.equal(copyImgRes.status, 200);
    assert.equal(h.calls.copyImageToClipboard[0], imgPath);

    const retryRes = await fetch(
      `${baseUrl}/api/local/items/link-act/retry-enrich`,
      { method: "POST" },
    );
    assert.equal(retryRes.status, 202);
    assert.deepEqual(h.calls.enqueued, ["link-act"]);
    assert.equal(h.store.getItem("link-act").enrich_status, "pending");

    const syncRes = await fetch(`${baseUrl}/api/local/sync-now`, {
      method: "POST",
    });
    assert.equal(syncRes.status, 200);
    assert.equal(h.calls.syncOnce, 1);

    const uiHtml = await fetch(`${baseUrl}/`);
    assert.equal(uiHtml.status, 200);
    assert.match(uiHtml.headers.get("content-type") || "", /^text\/html\b/i);
    const htmlBody = await uiHtml.text();
    assert.match(htmlBody, /桌面直传/);

    const uiCss = await fetch(`${baseUrl}/styles.css`);
    assert.equal(uiCss.status, 200);
    assert.match(uiCss.headers.get("content-type") || "", /^text\/css\b/i);

    const uiJs = await fetch(`${baseUrl}/app.js`);
    assert.equal(uiJs.status, 200);
    assert.match(
      uiJs.headers.get("content-type") || "",
      /javascript/i,
    );

    const qrJs = await fetch(`${baseUrl}/qr.js`);
    assert.equal(qrJs.status, 200);
    assert.match(
      qrJs.headers.get("content-type") || "",
      /javascript/i,
    );
    assert.match(htmlBody, /手机扫码连接/);
    assert.match(htmlBody, /设置/);
    assert.match(htmlBody, /发给手机/);
    assert.match(htmlBody, /松手发给手机/);

    // Reject dangerous javascript: URL scheme on open-external
    h.store.upsertItem({
      id: "link-xss",
      kind: "link",
      url: "javascript:alert(1)",
      created_at: 8200,
    });
    const badExtRes = await fetch(
      `${baseUrl}/api/local/items/link-xss/open-external`,
      { method: "POST" },
    );
    assert.equal(badExtRes.status, 400);
  } finally {
    await h.cleanup();
  }
});

test("startDesktopDaemon initializes directories, DB, server on 127.0.0.1, and shuts down cleanly", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dd-daemon-"));
  const daemon = await startDesktopDaemon({
    envPath: path.join(root, "missing.env"),
    apiUrl: "http://127.0.0.1:1",
    apiToken: "",
    dropDir: path.join(root, "Drop"),
    dataDir: path.join(root, "Data"),
    port: 0,
    pollIntervalMs: 60000,
  });

  try {
    assert.equal(daemon.config.port, 0);
    assert.equal(daemon.bound.host, "127.0.0.1");
    assert.ok(daemon.bound.port > 0);
    assert.notEqual(daemon.bound.port, 43821);
    const res = await fetch(
      `http://127.0.0.1:${daemon.bound.port}/api/local/health`,
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.status.configured, false);
  } finally {
    await daemon.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("GET/POST /api/local/settings validates apiUrl, persists settings.json, mutates live config, runs health check, and triggers syncOnce", async () => {
  const fetchCalls = [];
  let healthOk = true;
  const h = createTestHarness({
    apiUrl: "https://drop.example.com",
    apiToken: "",
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      if (!healthOk) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, pendingCount: 0, usedBytes: 0, quotaBytes: 891289600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  try {
    const baseUrl = await h.start();

    // GET never exposes raw token
    const getRes = await fetch(`${baseUrl}/api/local/settings`);
    assert.equal(getRes.status, 200);
    const initial = await getRes.json();
    assert.equal(initial.apiUrl, "https://drop.example.com");
    assert.equal(initial.hasToken, false);
    assert.equal(initial.configured, false);
    assert.equal(initial.apiToken, undefined);

    // Reject invalid non-https non-127.0.0.1 apiUrl
    const badUrlRes = await fetch(`${baseUrl}/api/local/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiUrl: "http://evil.example.com" }),
    });
    assert.equal(badUrlRes.status, 400);

    // Valid update saves to settings.json, mutates live config, checks health, triggers syncOnce
    const newDropDir = path.join(h.root, "CustomDrop");
    const postRes = await fetch(`${baseUrl}/api/local/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiUrl: "https://custom.example.com/",
        apiToken: "  live-secret-token  ",
        dropDir: newDropDir,
      }),
    });
    assert.equal(postRes.status, 200);
    const savedJson = await postRes.json();
    assert.equal(savedJson.ok, true);
    assert.equal(savedJson.connected, true);
    assert.equal(savedJson.settings.apiUrl, "https://custom.example.com");
    assert.equal(savedJson.settings.hasToken, true);
    assert.equal(savedJson.settings.configured, true);
    assert.equal(savedJson.settings.dropDir, path.resolve(newDropDir));
    assert.equal(savedJson.settings.apiToken, undefined);

    assert.equal(h.config.apiUrl, "https://custom.example.com");
    assert.equal(h.config.apiToken, "live-secret-token");
    assert.equal(h.config.dropDir, path.resolve(newDropDir));
    assert.equal(h.config.videosDir, path.join(path.resolve(newDropDir), "视频"));
    assert.equal(h.config.imagesDir, path.join(path.resolve(newDropDir), "图片"));
    assert.equal(h.calls.syncOnce, 1);

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "https://custom.example.com/api/health");
    assert.equal(fetchCalls[0].init.headers.authorization, "Bearer live-secret-token");

    const diskSettings = JSON.parse(readFileSync(h.config.settingsPath, "utf8"));
    assert.equal(diskSettings.apiUrl, "https://custom.example.com");
    assert.equal(diskSettings.apiToken, "live-secret-token");

    // Empty apiToken in follow-up update preserves existing token; failed health returns connected: false
    healthOk = false;
    const partialRes = await fetch(`${baseUrl}/api/local/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiUrl: "http://127.0.0.1:8787/", apiToken: "" }),
    });
    assert.equal(partialRes.status, 200);
    const partialJson = await partialRes.json();
    assert.equal(partialJson.ok, true);
    assert.equal(partialJson.connected, false);
    assert.match(partialJson.error, /401/);
    assert.equal(h.config.apiToken, "live-secret-token");
    assert.equal(h.calls.syncOnce, 1);
  } finally {
    await h.cleanup();
  }
});

test("POST /api/local/pair-code requires configured token and returns webUrl + apkUrl from mocked upstream", async () => {
  const unconfigured = createTestHarness({ apiToken: "" });
  try {
    const baseUrl = await unconfigured.start();
    const res = await fetch(`${baseUrl}/api/local/pair-code`, { method: "POST" });
    assert.equal(res.status, 400);
  } finally {
    await unconfigured.cleanup();
  }

  const fakeCode = "0123456789abcdef".repeat(3);
  const requests = [];
  const h = createTestHarness({
    apiUrl: "https://drop.example.com",
    apiToken: "pair-secret-tok",
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({ code: fakeCode, expiresAt: 1700000090000, ttlSec: 90 }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    },
  });

  try {
    const baseUrl = await h.start();
    const res = await fetch(`${baseUrl}/api/local/pair-code`, { method: "POST" });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.code, fakeCode);
    assert.equal(json.ttlSec, 90);
    assert.equal(json.expiresAt, 1700000090000);
    assert.equal(json.webUrl, `https://drop.example.com/?pair=${fakeCode}`);
    assert.equal(
      json.apkUrl,
      `desktopdrop://pair?server=${encodeURIComponent("https://drop.example.com")}&code=${fakeCode}`,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://drop.example.com/api/pair/create");
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.headers.authorization, "Bearer pair-secret-tok");
  } finally {
    await h.cleanup();
  }
});

test("POST /api/local/send-to-phone (JSON, streamed binary, streamed multipart, localPath guard), GET /api/local/outbox, and DELETE /api/local/outbox/:id", async () => {
  const sendCalls = [];
  const cancelCalls = [];
  const outboxList = [
    {
      id: "out-1",
      direction: "pc_to_phone",
      kind: "text",
      status: "pending",
      textContent: "hello phone",
      createdAt: 1700000000000,
    },
    {
      id: "out-2",
      direction: "pc_to_phone",
      kind: "file",
      status: "synced",
      filename: "notes.pdf",
      totalBytes: 1024,
      createdAt: 1700000001000,
    },
  ];

  const h = createTestHarness({
    syncEngine: {
      getStatus() {
        return { running: false, polling: true, configured: true };
      },
      async syncOnce() {
        return { ok: true };
      },
      async sendToPhone(payload) {
        let capturedBytes = null;
        if (payload.filePath) {
          capturedBytes = readFileSync(payload.filePath);
        }
        const item = {
          id: `sent-${sendCalls.length + 1}`,
          direction: "pc_to_phone",
          kind: payload.text ? "text" : "file",
          status: "pending",
          filename: payload.fileName || "",
          mimeType: payload.mimeType || "",
          textContent: payload.text || "",
          createdAt: Date.now(),
        };
        sendCalls.push({ payload, capturedBytes, item });
        return item;
      },
      async listOutbox() {
        return outboxList;
      },
      async cancelOutbox(id) {
        cancelCalls.push(id);
        return { ok: true, id };
      },
    },
  });

  try {
    const baseUrl = await h.start();

    // Connect SSE to verify outbox:updated broadcasts
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/local/events`, {
      signal: sseController.signal,
    });
    const sseReader = sseRes.body.getReader();
    await readSseUntil(sseReader, (txt) => txt.includes(":"));

    // 1. JSON text send
    const textRes = await fetch(`${baseUrl}/api/local/send-to-phone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "下楼拿快递" }),
    });
    assert.equal(textRes.status, 201);
    const textJson = await textRes.json();
    assert.equal(textJson.ok, true);
    assert.equal(textJson.item.id, "sent-1");
    assert.equal(sendCalls[0].payload.text, "下楼拿快递");

    const sseAfterSend = await readSseUntil(
      sseReader,
      (txt) => txt.includes("event: outbox:updated") && txt.includes('"sent-1"'),
    );
    assert.match(sseAfterSend, /event: outbox:updated/);

    // 2. Streamed raw binary with ?name=...&type=...
    const binPayload = Buffer.from("RAW-BINARY-PDF-CONTENT");
    const binRes = await fetch(
      `${baseUrl}/api/local/send-to-phone?name=${encodeURIComponent("bad:name?.pdf")}&type=${encodeURIComponent("application/pdf")}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: binPayload,
      },
    );
    assert.equal(binRes.status, 201);
    const binJson = await binRes.json();
    assert.equal(binJson.item.filename, "bad_name_.pdf");
    assert.equal(binJson.item.mimeType, "application/pdf");
    assert.deepEqual(sendCalls[1].capturedBytes, binPayload);

    // Temp file must be unlinked after request completes
    const tmpDir = path.join(h.config.dataDir, "tmp");
    assert.deepEqual(readdirSync(tmpDir), []);

    // 3. Streamed multipart/form-data
    const mpPayload = Buffer.from("MULTIPART-FILE-BYTES-12345");
    const form = new FormData();
    form.append(
      "file",
      new Blob([mpPayload], { type: "image/png" }),
      "clip*photo.png",
    );
    const mpRes = await fetch(`${baseUrl}/api/local/send-to-phone`, {
      method: "POST",
      body: form,
    });
    assert.equal(mpRes.status, 201);
    const mpJson = await mpRes.json();
    assert.equal(mpJson.item.filename, "clip_photo.png");
    assert.equal(mpJson.item.mimeType, "image/png");
    assert.deepEqual(sendCalls[2].capturedBytes, mpPayload);
    assert.deepEqual(readdirSync(tmpDir), []);

    // 4. localPath inside allowed root vs traversal 403
    const allowedFile = path.join(h.config.dropDir, "manual.pdf");
    writeFileSync(allowedFile, "ALLOWED-LOCAL-FILE");
    const allowedRes = await fetch(`${baseUrl}/api/local/send-to-phone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ localPath: allowedFile }),
    });
    assert.equal(allowedRes.status, 201);
    assert.equal(sendCalls[3].payload.filePath, allowedFile);
    assert.deepEqual(sendCalls[3].capturedBytes, Buffer.from("ALLOWED-LOCAL-FILE"));

    const outsideFile = path.join(h.root, "secret.txt");
    writeFileSync(outsideFile, "TOP-SECRET");
    const traversalRes = await fetch(`${baseUrl}/api/local/send-to-phone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ localPath: outsideFile }),
    });
    assert.equal(traversalRes.status, 403);

    const siblingTraversalRes = await fetch(`${baseUrl}/api/local/send-to-phone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ localPath: path.join(h.config.dropDir, "..", "secret.txt") }),
    });
    assert.equal(siblingTraversalRes.status, 403);

    // 5. GET /api/local/outbox
    const outboxRes = await fetch(`${baseUrl}/api/local/outbox`);
    assert.equal(outboxRes.status, 200);
    const outboxJson = await outboxRes.json();
    assert.equal(outboxJson.ok, true);
    assert.deepEqual(outboxJson.items, outboxList);

    // 6. DELETE /api/local/outbox/:id
    const delRes = await fetch(`${baseUrl}/api/local/outbox/out-1`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.deepEqual(delJson, { ok: true, id: "out-1" });
    assert.deepEqual(cancelCalls, ["out-1"]);

    const sseAfterCancel = await readSseUntil(
      sseReader,
      (txt) => txt.includes("event: outbox:updated") && txt.includes('"cancelled":true'),
    );
    assert.match(sseAfterCancel, /"out-1"/);

    sseController.abort();
    await sseReader.cancel().catch(() => {});
  } finally {
    await h.cleanup();
  }
});

test("GET /api/local/check-update reports newer release, up-to-date status, and offline fallback gracefully", async () => {
  let nextMode = "newer";
  const h = createTestHarness({
    fetchImpl: async (url) => {
      assert.match(String(url), /api\.github\.com\/repos\/Daryl-J\/phone-pc-drop\/releases\/latest/);
      if (nextMode === "newer") {
        return new Response(
          JSON.stringify({
            tag_name: "v9.9.0",
            html_url: "https://github.com/Daryl-J/phone-pc-drop/releases/tag/v9.9.0",
            assets: [
              {
                name: "Desktop.Drop_9.9.0_x64-setup.exe",
                browser_download_url:
                  "https://github.com/Daryl-J/phone-pc-drop/releases/download/v9.9.0/Desktop.Drop_9.9.0_x64-setup.exe",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (nextMode === "same") {
        return new Response(
          JSON.stringify({
            tag_name: "v1.0.0",
            html_url: "https://github.com/Daryl-J/phone-pc-drop/releases/tag/v1.0.0",
            assets: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("Network down");
    },
  });

  try {
    const baseUrl = await h.start();

    const newerRes = await fetch(`${baseUrl}/api/local/check-update`);
    assert.equal(newerRes.status, 200);
    const newerJson = await newerRes.json();
    assert.equal(newerJson.ok, true);
    assert.equal(newerJson.hasUpdate, true);
    assert.equal(newerJson.latestVersion, "9.9.0");
    assert.match(newerJson.installerUrl, /Desktop\.Drop_9\.9\.0_x64-setup\.exe$/);

    nextMode = "same";
    const sameRes = await fetch(`${baseUrl}/api/local/check-update`);
    assert.equal(sameRes.status, 200);
    const sameJson = await sameRes.json();
    assert.equal(sameJson.ok, true);
    assert.equal(sameJson.hasUpdate, false);

    nextMode = "fail";
    const failRes = await fetch(`${baseUrl}/api/local/check-update`);
    assert.equal(failRes.status, 200);
    const failJson = await failRes.json();
    assert.equal(failJson.ok, false);
    assert.match(failJson.error, /Network down/);
  } finally {
    await h.cleanup();
  }
});

test("Desktop UI drag-drop config, modal composer dropzone, and valid light-dark() CSS tokens are intact", () => {
  const tauriConf = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../src-tauri/tauri.conf.json"), "utf8"),
  );
  assert.equal(tauriConf.app.windows[0].dragDropEnabled, false);

  const desktopHtml = readFileSync(
    path.resolve(import.meta.dirname, "../desktop/ui/index.html"),
    "utf8",
  );
  assert.match(desktopHtml, /id="sendComposer"/);
  assert.match(desktopHtml, /id="sendCancelUploadBtn"/);
  assert.match(desktopHtml, /id="checkDesktopUpdateBtn"/);

  for (const cssRel of ["../desktop/ui/styles.css", "../public/styles.css"]) {
    const css = readFileSync(path.resolve(import.meta.dirname, cssRel), "utf8");
    const lightDarkCalls = css.match(/light-dark\([^)]*\)/g) || [];
    for (const call of lightDarkCalls) {
      assert.doesNotMatch(
        call,
        /\d+px/,
        `${cssRel} must only pass <color> values to light-dark(), found: ${call}`,
      );
    }
  }
});
