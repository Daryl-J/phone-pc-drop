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
  truncateSync,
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
    queueDirections: [],
    ackIds: [],
    chunkRequests: [],
    coverRequests: [],
    createdItems: [],
    uploadedChunks: new Map(),
    chunkPutAttempts: new Map(),
    completedIds: [],
    recentDirections: [],
    deletedIds: [],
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
      state.queueDirections.push(url.searchParams.get("direction"));
      if (handlers.onQueue) {
        return handlers.onQueue(req, res, state, url);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: handlers.items || [] }));
      return;
    }

    if (pathname === "/api/items" && req.method === "POST") {
      const contentType = String(req.headers["content-type"] || "");
      if (contentType.includes("multipart/form-data")) {
        const rawBuf = await new Promise((resolve, reject) => {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => resolve(Buffer.concat(chunks)));
          req.on("error", reject);
        });
        const webReq = new Request("http://127.0.0.1/api/items", {
          method: "POST",
          headers: { "content-type": contentType },
          body: rawBuf,
        });
        const form = await webReq.formData();
        const fileEntry = form.get("file");
        const fileBuf = Buffer.from(await fileEntry.arrayBuffer());
        const item = {
          id: `mp-${state.createdItems.length + 1}`,
          direction: String(form.get("direction") || ""),
          kind: String(form.get("kind") || ""),
          filename: String(fileEntry.name || ""),
          mimeType: String(fileEntry.type || ""),
          totalBytes: fileBuf.byteLength,
          status: "pending",
          createdAt: Date.now(),
        };
        state.createdItems.push({ mode: "multipart", item, bytes: fileBuf });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ item }));
        return;
      }

      const bodyChunks = [];
      for await (const c of req) bodyChunks.push(c);
      const body = JSON.parse(Buffer.concat(bodyChunks).toString("utf8"));
      if (body.mode === "chunked") {
        const chunkSize = Number(body.chunkSize || 8388608);
        const totalChunks = Math.ceil(body.totalBytes / chunkSize);
        const item = {
          id: `chk-${state.createdItems.length + 1}`,
          direction: body.direction,
          kind: body.kind,
          filename: body.filename,
          mimeType: body.mimeType,
          totalBytes: body.totalBytes,
          chunkSize,
          totalChunks,
          status: "uploading",
          createdAt: Date.now(),
        };
        state.createdItems.push({ mode: "chunked", body, item });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ item, chunkSize, totalChunks }));
        return;
      }

      const item = {
        id: `txt-${state.createdItems.length + 1}`,
        direction: body.direction,
        kind: body.url || (body.text && /^https?:\/\//.test(body.text)) ? "link" : "text",
        textContent: body.text || "",
        url: body.url || "",
        status: "pending",
        createdAt: Date.now(),
      };
      state.createdItems.push({ mode: "json", body, item });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ item }));
      return;
    }

    const chunkMatch = pathname.match(/^\/api\/items\/([^/]+)\/chunks\/(\d+)$/);
    if (chunkMatch && req.method === "PUT") {
      const id = decodeURIComponent(chunkMatch[1]);
      const index = Number(chunkMatch[2]);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const buf = Buffer.concat(chunks);
      const key = `${id}:${index}`;
      const attempt = (state.chunkPutAttempts.get(key) || 0) + 1;
      state.chunkPutAttempts.set(key, attempt);

      if (handlers.onPutChunk) {
        const customResp = await handlers.onPutChunk({
          id,
          index,
          attempt,
          buf,
          headers: req.headers,
        });
        if (customResp) {
          res.writeHead(customResp.status, { "content-type": "application/json" });
          res.end(JSON.stringify(customResp.body || {}));
          return;
        }
      }

      const headerSha = String(req.headers["x-chunk-sha256"] || "").toLowerCase();
      const actualSha = sha256Hex(buf);
      if (!headerSha || headerSha !== actualSha) {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Chunk SHA-256 mismatch" }));
        return;
      }

      state.uploadedChunks.set(key, { buf, sha256: actualSha });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id, index, byteLength: buf.byteLength, sha256: actualSha }));
      return;
    }

    const completeMatch = pathname.match(/^\/api\/items\/([^/]+)\/complete$/);
    if (completeMatch && req.method === "POST") {
      const id = decodeURIComponent(completeMatch[1]);
      state.completedIds.push(id);
      const entry = state.createdItems.find((x) => x.item.id === id);
      const item = entry ? { ...entry.item, status: "pending" } : { id, status: "pending" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ item }));
      return;
    }

    if (pathname === "/api/recent" && req.method === "GET") {
      state.recentDirections.push(url.searchParams.get("direction"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: handlers.recentItems || [] }));
      return;
    }

    const itemDeleteMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
    if (itemDeleteMatch && req.method === "DELETE") {
      const id = decodeURIComponent(itemDeleteMatch[1]);
      state.deletedIds.push(id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id }));
      return;
    }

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
    assert.deepEqual(mock.state.queueDirections, ["phone_to_pc"]);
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

test("sendToPhone handles text, url, multipart <=15 MiB (image & file), chunked >15 MiB with SHA-256 + retry, >250 MB local reject, listOutbox, and cancelOutbox", async () => {
  const env = createTempEnv();
  const recentSample = [
    { id: "out-1", direction: "pc_to_phone", kind: "text", status: "pending", title: "备忘" },
    { id: "out-2", direction: "pc_to_phone", kind: "file", status: "synced", filename: "doc.pdf" },
  ];
  let failChunk1Once = true;

  const mock = await startMockCloudServer({
    recentItems: recentSample,
    onPutChunk({ index, attempt }) {
      if (index === 1 && attempt === 1 && failChunk1Once) {
        failChunk1Once = false;
        return { status: 502, body: { error: "Temporary gateway error" } };
      }
      return null;
    },
  });

  try {
    // 1. Unconfigured handling (zero HTTP requests)
    const unconfEngine = createSyncEngine({
      config: { ...env.config, apiToken: "" },
      store: env.store,
    });
    assert.deepEqual(await unconfEngine.listOutbox(), []);
    await assert.rejects(() => unconfEngine.sendToPhone({ text: "hello" }), /尚未配置/);
    await assert.rejects(() => unconfEngine.cancelOutbox("out-1"), /尚未配置/);

    env.config.apiUrl = mock.baseUrl;
    const engine = createSyncEngine({
      config: env.config,
      store: env.store,
    });

    // 2. Reject >250 MB locally BEFORE any HTTP call
    const hugePath = path.join(env.root, "huge.bin");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, 262144001);
    await assert.rejects(
      () => engine.sendToPhone({ filePath: hugePath, fileName: "huge.bin" }),
      /250 MB/,
    );
    assert.equal(mock.state.createdItems.length, 0);

    // 3. Text & link sendToPhone
    const textItem = await engine.sendToPhone({ text: "记得带钥匙" });
    assert.equal(textItem.direction, "pc_to_phone");
    assert.equal(mock.state.createdItems[0].body.text, "记得带钥匙");
    assert.equal(mock.state.createdItems[0].body.direction, "pc_to_phone");

    const urlItem = await engine.sendToPhone({ url: "https://example.com/article" });
    assert.equal(urlItem.direction, "pc_to_phone");
    assert.equal(mock.state.createdItems[1].body.url, "https://example.com/article");
    assert.equal(mock.state.createdItems[1].body.direction, "pc_to_phone");

    // 4. Multipart <=15 MiB (kind: "file" for pdf and kind: "image" for png)
    const pdfBytes = Buffer.from("%PDF-1.4\nhello");
    const pdfItem = await engine.sendToPhone({
      bytes: pdfBytes,
      fileName: "report.pdf",
      mimeType: "application/pdf",
    });
    assert.equal(pdfItem.direction, "pc_to_phone");
    assert.equal(pdfItem.kind, "file");
    assert.equal(pdfItem.filename, "report.pdf");
    assert.deepEqual(mock.state.createdItems[2].bytes, pdfBytes);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const pngItem = await engine.sendToPhone({
      bytes: pngBytes,
      fileName: "shot.png",
      mimeType: "image/png",
    });
    assert.equal(pngItem.direction, "pc_to_phone");
    assert.equal(pngItem.kind, "image");

    // 5. Chunked >15 MiB from disk (17 MiB -> 8 + 8 + 1 MiB) with SHA-256, retry, and progress
    const bigPath = path.join(env.root, "archive.zip");
    const chunk0 = Buffer.alloc(8388608, 0x41);
    const chunk1 = Buffer.alloc(8388608, 0x42);
    const chunk2 = Buffer.alloc(1048576, 0x43);
    writeFileSync(bigPath, Buffer.concat([chunk0, chunk1, chunk2]));

    const progressEvents = [];
    const chunkedItem = await engine.sendToPhone({
      filePath: bigPath,
      fileName: "archive.zip",
      mimeType: "application/zip",
      retryDelayMs: 1,
      onProgress(p) {
        progressEvents.push(p);
      },
    });

    assert.equal(chunkedItem.direction, "pc_to_phone");
    assert.equal(chunkedItem.kind, "file");
    assert.equal(chunkedItem.status, "pending");
    assert.equal(mock.state.createdItems[4].body.mode, "chunked");
    assert.equal(mock.state.createdItems[4].body.direction, "pc_to_phone");
    assert.equal(mock.state.createdItems[4].body.chunkSize, 8388608);
    assert.equal(mock.state.chunkPutAttempts.get(`${chunkedItem.id}:1`), 2);
    assert.deepEqual(mock.state.completedIds, [chunkedItem.id]);
    assert.equal(
      mock.state.uploadedChunks.get(`${chunkedItem.id}:0`).sha256,
      sha256Hex(chunk0),
    );
    assert.equal(
      mock.state.uploadedChunks.get(`${chunkedItem.id}:1`).sha256,
      sha256Hex(chunk1),
    );
    assert.equal(
      mock.state.uploadedChunks.get(`${chunkedItem.id}:2`).sha256,
      sha256Hex(chunk2),
    );
    assert.ok(progressEvents.some((p) => p.phase === "init" && p.percent === 0));
    assert.ok(progressEvents.some((p) => p.phase === "complete" && p.percent === 100));

    // 6. listOutbox & cancelOutbox
    const outbox = await engine.listOutbox();
    assert.deepEqual(outbox, recentSample);
    assert.deepEqual(mock.state.recentDirections, ["pc_to_phone"]);

    const cancelRes = await engine.cancelOutbox("out-1");
    assert.equal(cancelRes.ok, true);
    assert.deepEqual(mock.state.deletedIds, ["out-1"]);
  } finally {
    await mock.close();
    env.cleanup();
  }
});

test("sendToPhone retries transient direct-upload errors, infers HTML/Office MIME types, emits non-zero initial progress, and aborts hung requests via requestTimeoutMs", async () => {
  const env = createTempEnv();
  try {
    let directAttempts = 0;
    const progressPercents = [];

    const engine = createSyncEngine({
      config: { ...env.config, apiUrl: "https://drop.example.test", apiToken: "tok" },
      store: env.store,
      requestTimeoutMs: 60,
      transferTimeoutMs: 60,
      async fetchImpl(url, init) {
        if (String(url).endsWith("/api/items")) {
          directAttempts += 1;
          if (directAttempts === 1) {
            return new Response(JSON.stringify({ error: "Upstream 502" }), {
              status: 502,
              headers: { "content-type": "application/json" },
            });
          }
          const form = await new Request(url, {
            method: "POST",
            headers: init.headers,
            body: init.body,
          }).formData();
          const uploadedFile = form.get("file");
          return new Response(
            JSON.stringify({
              item: {
                id: "html-1",
                direction: "pc_to_phone",
                kind: "file",
                filename: uploadedFile.name,
                mimeType: uploadedFile.type,
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    const item = await engine.sendToPhone({
      bytes: Buffer.from("<h1>复习资料</h1>", "utf8"),
      fileName: "英语B考试_复习与自测.html",
      retryDelayMs: 1,
      onProgress(p) {
        progressPercents.push(p.percent);
      },
    });

    assert.equal(directAttempts, 2);
    assert.equal(item.filename, "英语B考试_复习与自测.html");
    assert.equal(item.mimeType, "text/html");
    assert.equal(progressPercents[0], 15);
    assert.equal(progressPercents[progressPercents.length - 1], 100);

    // Timeout verification: hung fetch must abort cleanly and release syncOnce mutex
    const hungEngine = createSyncEngine({
      config: { ...env.config, apiUrl: "https://drop.example.test", apiToken: "tok" },
      store: env.store,
      requestTimeoutMs: 40,
      transferTimeoutMs: 40,
      fetchImpl(_url, init) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    const syncRes = await hungEngine.syncOnce();
    assert.equal(syncRes.ok, false);
    assert.match(syncRes.error, /超时/);
    assert.equal(hungEngine.getStatus().running, false);

    await assert.rejects(
      () => hungEngine.sendToPhone({ text: "hello", maxRetries: 0 }),
      /超时/,
    );
  } finally {
    env.cleanup();
  }
});

test("syncOnce downloads phone_to_pc general file (kind: 'file') into config.filesDir with SHA-256 verification and ACK", async () => {
  const env = createTempEnv();
  const docBytes = Buffer.from("<html><body>复习笔记</body></html>", "utf8");
  const mock = await startMockCloudServer({
    items: [
      {
        id: "file-doc-1",
        kind: "file",
        platform: "",
        title: "复习笔记.html",
        textContent: "",
        url: "",
        filename: "复习笔记.html",
        mimeType: "text/html",
        totalBytes: docBytes.byteLength,
        chunkSize: docBytes.byteLength,
        totalChunks: 1,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: 1700000009000,
        chunks: [
          {
            index: 0,
            byteLength: docBytes.byteLength,
            sha256: sha256Hex(docBytes),
          },
        ],
      },
    ],
    getChunk(id, index) {
      return id === "file-doc-1" && index === 0 ? docBytes : null;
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
    assert.deepEqual(mock.state.ackIds, ["file-doc-1"]);

    const saved = env.store.getItem("file-doc-1");
    assert.equal(saved.kind, "file");
    assert.equal(saved.enrich_status, "done");
    assert.equal(saved.local_path, path.join(env.config.filesDir, "复习笔记.html"));
    assert.deepEqual(readFileSync(saved.local_path), docBytes);
  } finally {
    await mock.close();
    env.cleanup();
  }
});


