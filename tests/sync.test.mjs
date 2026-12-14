import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadDesktopConfig } from "../desktop/config.js";
import { openLocalDb } from "../desktop/db.js";
import { createSyncEngine } from "../desktop/sync.js";

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createTempEnv() {
  const root = mkdtempSync(path.join(tmpdir(), "dd-sync-"));
  const dropDir = path.join(root, "Drop");
  const dataDir = path.join(root, "Data");
  const config = loadDesktopConfig({
    envPath: path.join(root, "missing.env"),
    apiUrl: "http://127.0.0.1:1",
    apiToken: "secret-test-token",
    dropDir,
    dataDir,
    pollIntervalMs: 5000,
  });
  const store = openLocalDb(config.dbPath);
  return {
    root,
    config,
    store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function startMockCloudServer(handlers) {
  const state = {
    queueCalls: 0,
    ackIds: [],
    chunkRequests: [],
    coverRequests: [],
  };

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || "";
    if (auth !== "Bearer secret-test-token") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const { pathname } = url;

    if (pathname === "/api/queue" && req.method === "GET") {
      state.queueCalls += 1;
      if (handlers.onQueue) {
        return handlers.onQueue(req, res, state);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: handlers.items || [] }));
      return;
    }

    const chunkMatch = pathname.match(/^\/api\/items\/([^/]+)\/chunks\/(\d+)$/);
    if (chunkMatch && req.method === "GET") {
      const id = decodeURIComponent(chunkMatch[1]);
      const index = Number(chunkMatch[2]);
      state.chunkRequests.push({ id, index });
      const buf = handlers.getChunk?.(id, index);
      if (!buf) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Chunk not found" }));
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(buf.byteLength),
      });
      res.end(buf);
      return;
    }

    const coverMatch = pathname.match(/^\/api\/items\/([^/]+)\/cover$/);
    if (coverMatch && req.method === "GET") {
      const id = decodeURIComponent(coverMatch[1]);
      state.coverRequests.push(id);
      const cover = handlers.getCover?.(id);
      if (!cover) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Cover not found" }));
        return;
      }
      res.writeHead(200, {
        "content-type": cover.contentType || "image/png",
        "content-length": String(cover.bytes.byteLength),
      });
      res.end(cover.bytes);
      return;
    }

    const ackMatch = pathname.match(/^\/api\/items\/([^/]+)\/ack$/);
    if (ackMatch && req.method === "POST") {
      const id = decodeURIComponent(ackMatch[1]);
      state.ackIds.push(id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, item: { id, status: "synced" } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("syncOnce downloads multi-chunk video, verifies SHA-256, moves from .part to 视频/, inserts SQLite, and ACKs", async () => {
  const env = createTempEnv();
  const chunk0 = Buffer.from("video-header-0000");
  const chunk1 = Buffer.from("video-payload-1111");
  const fullVideo = Buffer.concat([chunk0, chunk1]);

  const mock = await startMockCloudServer({
    items: [
      {
        id: "vid-1",
        kind: "video",
        platform: "",
        title: "测试视频",
        textContent: "",
        url: "",
        filename: "clip:bad?.mp4",
        mimeType: "video/mp4",
        totalBytes: fullVideo.byteLength,
        chunkSize: chunk0.byteLength,
        totalChunks: 2,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1700000000000,
        chunks: [
          { index: 0, byteLength: chunk0.byteLength, sha256: sha256Hex(chunk0) },
          { index: 1, byteLength: chunk1.byteLength, sha256: sha256Hex(chunk1) },
        ],
      },
    ],
    getChunk(id, index) {
      if (id !== "vid-1") return null;
      return index === 0 ? chunk0 : index === 1 ? chunk1 : null;
    },
  });

  try {
    env.config.apiUrl = mock.baseUrl;
    const syncedEvents = [];
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
      onItemSynced(item) {
        syncedEvents.push(item);
      },
    });

    const result = await engine.syncOnce();
    assert.equal(result.ok, true);
    assert.deepEqual(mock.state.ackIds, ["vid-1"]);

    const saved = env.store.getItem("vid-1");
    assert.ok(saved);
    assert.equal(saved.kind, "video");
    assert.equal(saved.enrich_status, "pending");
    assert.equal(saved.local_path, path.join(env.config.videosDir, "clip_bad_.mp4"));
    assert.deepEqual(readFileSync(saved.local_path), fullVideo);

    const tmpDir = path.join(env.config.dataDir, "tmp");
    if (existsSync(tmpDir)) {
      assert.deepEqual(readdirSync(tmpDir), []);
    }
    assert.equal(syncedEvents.length, 1);
    assert.equal(syncedEvents[0].id, "vid-1");
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("syncOnce deletes .part file, skips SQLite insert, and NEVER sends ACK when chunk SHA-256 fails", async () => {
  const env = createTempEnv();
  const chunk0 = Buffer.from("good-chunk-0");
  const chunk1Expected = Buffer.from("expected-chunk-1");
  const chunk1Corrupted = Buffer.from("corrupted-chunk-1");

  const mock = await startMockCloudServer({
    items: [
      {
        id: "vid-corrupt",
        kind: "video",
        platform: "",
        title: "损坏视频",
        textContent: "",
        url: "",
        filename: "broken.mp4",
        mimeType: "video/mp4",
        totalBytes: chunk0.byteLength + chunk1Expected.byteLength,
        chunkSize: chunk0.byteLength,
        totalChunks: 2,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1700000001000,
        chunks: [
          { index: 0, byteLength: chunk0.byteLength, sha256: sha256Hex(chunk0) },
          {
            index: 1,
            byteLength: chunk1Expected.byteLength,
            sha256: sha256Hex(chunk1Expected),
          },
        ],
      },
    ],
    getChunk(id, index) {
      if (id !== "vid-corrupt") return null;
      return index === 0 ? chunk0 : index === 1 ? chunk1Corrupted : null;
    },
  });

  try {
    env.config.apiUrl = mock.baseUrl;
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
    });

    const result = await engine.syncOnce();
    assert.equal(mock.state.ackIds.length, 0);
    assert.equal(env.store.getItem("vid-corrupt"), null);
    assert.equal(existsSync(path.join(env.config.videosDir, "broken.mp4")), false);

    const partPath = path.join(env.config.dataDir, "tmp", "vid-corrupt.part");
    assert.equal(existsSync(partPath), false);
    assert.equal(result.failed.length, 1);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("syncOnce mutex skips concurrent overlapping invocations without duplicate downloads", async () => {
  const env = createTempEnv();
  const imgBytes = Buffer.from("fake-image-bytes");

  const mock = await startMockCloudServer({
    async onQueue(_req, res) {
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: "img-mutex",
              kind: "image",
              platform: "",
              title: "图片",
              textContent: "",
              url: "",
              filename: "photo.jpg",
              mimeType: "image/jpeg",
              totalBytes: imgBytes.byteLength,
              chunkSize: imgBytes.byteLength,
              totalChunks: 1,
              hasCoverChunk: false,
              coverMime: "",
              createdAt: 1700000002000,
              chunks: [
                {
                  index: 0,
                  byteLength: imgBytes.byteLength,
                  sha256: sha256Hex(imgBytes),
                },
              ],
            },
          ],
        }),
      );
    },
    getChunk(id, index) {
      return id === "img-mutex" && index === 0 ? imgBytes : null;
    },
  });

  try {
    env.config.apiUrl = mock.baseUrl;
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
    });

    const [first, second] = await Promise.all([
      engine.syncOnce(),
      engine.syncOnce(),
    ]);

    assert.equal(second.skipped, true);
    assert.equal(first.ok, true);
    assert.equal(mock.state.queueCalls, 1);
    assert.deepEqual(mock.state.ackIds, ["img-mutex"]);
    assert.deepEqual(readdirSync(env.config.imagesDir), ["photo.jpg"]);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("syncOnce handles unconfigured state, link cover download, text items, idempotent ACK, and duplicate filename numbering", async () => {
  const env = createTempEnv();
  const unconfiguredEngine = createSyncEngine({
    config: { ...env.config, apiToken: "" },
    store: env.store,
  });
  const unconfResult = await unconfiguredEngine.syncOnce();
  assert.equal(unconfResult.ok, false);
  assert.equal(unconfResult.reason, "unconfigured");

  // Pre-create photo.jpg on disk and an already-synced item in SQLite
  mkdirSync(env.config.imagesDir, { recursive: true });
  writeFileSync(path.join(env.config.imagesDir, "photo.jpg"), "existing-photo");
  env.store.upsertItem({
    id: "already-local",
    kind: "text",
    platform: "",
    title: "已入库",
    text_content: "hello",
    enrich_status: "done",
    created_at: 1699999999000,
    synced_at: 1699999999500,
  });

  const imgBytes = Buffer.from("new-photo-bytes");
  const coverBytes = Buffer.from("png-cover-bytes");

  const mock = await startMockCloudServer({
    items: [
      {
        id: "already-local",
        kind: "text",
        platform: "",
        title: "已入库",
        textContent: "hello",
        url: "",
        filename: "",
        mimeType: "",
        totalBytes: 0,
        chunkSize: 0,
        totalChunks: 0,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1699999999000,
        chunks: [],
      },
      {
        id: "img-dup",
        kind: "image",
        platform: "",
        title: "新图片",
        textContent: "",
        url: "",
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        totalBytes: imgBytes.byteLength,
        chunkSize: imgBytes.byteLength,
        totalChunks: 1,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1700000003000,
        chunks: [
          {
            index: 0,
            byteLength: imgBytes.byteLength,
            sha256: sha256Hex(imgBytes),
          },
        ],
      },
      {
        id: "link-cover",
        kind: "link",
        platform: "wechat_channel",
        title: "视频号分享",
        textContent: "视频号分享内容",
        url: "https://channels.weixin.qq.com/test",
        filename: "",
        mimeType: "",
        totalBytes: coverBytes.byteLength,
        chunkSize: 0,
        totalChunks: 0,
        hasCoverChunk: true,
        coverMime: "image/png",
        createdAt: 1700000004000,
        chunks: [],
      },
      {
        id: "txt-1",
        kind: "text",
        platform: "",
        title: "备忘",
        textContent: "记得买牛奶",
        url: "",
        filename: "",
        mimeType: "",
        totalBytes: 0,
        chunkSize: 0,
        totalChunks: 0,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1700000005000,
        chunks: [],
      },
    ],
    getChunk(id, index) {
      return id === "img-dup" && index === 0 ? imgBytes : null;
    },
    getCover(id) {
      return id === "link-cover"
        ? { bytes: coverBytes, contentType: "image/png" }
        : null;
    },
  });

  try {
    env.config.apiUrl = mock.baseUrl;
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
    });
    const res = await engine.syncOnce();
    assert.equal(res.ok, true);
    assert.deepEqual(mock.state.ackIds, [
      "already-local",
      "img-dup",
      "link-cover",
      "txt-1",
    ]);

    assert.equal(
      readFileSync(path.join(env.config.imagesDir, "photo.jpg"), "utf8"),
      "existing-photo",
    );
    const imgItem = env.store.getItem("img-dup");
    assert.equal(
      imgItem.local_path,
      path.join(env.config.imagesDir, "photo (2).jpg"),
    );

    const linkItem = env.store.getItem("link-cover");
    assert.equal(linkItem.enrich_status, "pending");
    assert.equal(
      linkItem.cover_path,
      path.join(env.config.coversDir, "link-cover.png"),
    );
    assert.deepEqual(readFileSync(linkItem.cover_path), coverBytes);

    const txtItem = env.store.getItem("txt-1");
    assert.equal(txtItem.enrich_status, "done");

    // Verify db.js query/update/delete operations
    assert.equal(env.store.listItems({ kind: "link" }).length, 1);
    assert.equal(env.store.listItems({ q: "牛奶" }).length, 1);
    env.store.updateEnrichment("link-cover", {
      summary: "新简介",
      author: "测试号",
      enrich_status: "done",
    });
    assert.equal(env.store.getItem("link-cover").summary, "新简介");
    env.store.updateCover("txt-1", path.join(env.config.coversDir, "custom.jpg"));
    assert.ok(env.store.getItem("txt-1").cover_path.endsWith("custom.jpg"));
    assert.equal(env.store.deleteItem("txt-1"), true);
    assert.equal(env.store.getItem("txt-1"), null);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("syncOnce does not wedge mutex if onStatusChange throws synchronously", async () => {
  const env = createTempEnv();
  const mock = await startMockCloudServer({
    items: [],
  });

  try {
    env.config.apiUrl = mock.baseUrl;
    let statusCalls = 0;
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
      onStatusChange() {
        statusCalls += 1;
        throw new Error("listener boom");
      },
    });

    const first = await engine.syncOnce();
    assert.equal(first.ok, true);
    assert.equal(engine.getStatus().running, false);

    const second = await engine.syncOnce();
    assert.equal(second.ok, true);
    assert.notEqual(second.skipped, true);
    assert.equal(mock.state.queueCalls, 2);
    assert.ok(statusCalls >= 4);
  } finally {
    await mock.close();
    env.cleanup();
  }
});


