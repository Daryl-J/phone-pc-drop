import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

import { LIMITS, createWorkerHandler } from "../worker/index.js";

const MIGRATION_SQL = [
  readFileSync(
    resolve(import.meta.dirname, "../migrations/0001_init.sql"),
    "utf8",
  ),
  readFileSync(
    resolve(import.meta.dirname, "../migrations/0002_pairing.sql"),
    "utf8",
  ),
  readFileSync(
    resolve(import.meta.dirname, "../migrations/0003_direction.sql"),
    "utf8",
  ),
].join("\n");

const TEST_TOKEN = "test-drop-secret-token";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function createFakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

  function wrapStatement(sql, args = []) {
    const stmt = sqlite.prepare(sql);
    return {
      bind(...boundArgs) {
        return wrapStatement(sql, boundArgs);
      },
      async all() {
        const results = stmt.all(...args);
        return {
          results,
          success: true,
          meta: { changes: 0, last_row_id: 0 },
        };
      },
      async first(colName) {
        const row = stmt.get(...args);
        if (!row) {
          return null;
        }
        if (typeof colName === "string") {
          return row[colName] ?? null;
        }
        return row;
      },
      async run() {
        const info = stmt.run(...args);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await statement.run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

function createFakeKv() {
  const store = new Map();
  const deleteCalls = [];
  return {
    store,
    deleteCalls,
    list() {
      throw new Error("KV.list() is forbidden");
    },
    async put(key, value, options = {}) {
      const bytes =
        value instanceof ArrayBuffer
          ? new Uint8Array(value.slice(0))
          : Uint8Array.from(value);
      store.set(key, {
        bytes,
        metadata: options.metadata ?? null,
        expirationTtl: options.expirationTtl ?? null,
      });
    },
    async get(key, type) {
      const entry = store.get(key);
      if (!entry) {
        return null;
      }
      if (type === "arrayBuffer") {
        return entry.bytes.buffer.slice(
          entry.bytes.byteOffset,
          entry.bytes.byteOffset + entry.bytes.byteLength,
        );
      }
      return entry.bytes;
    },
    async getWithMetadata(key, type) {
      const entry = store.get(key);
      if (!entry) {
        return { value: null, metadata: null };
      }
      const value =
        type === "arrayBuffer"
          ? entry.bytes.buffer.slice(
              entry.bytes.byteOffset,
              entry.bytes.byteOffset + entry.bytes.byteLength,
            )
          : entry.bytes;
      return {
        value,
        metadata: entry.metadata,
      };
    },
    async delete(key) {
      deleteCalls.push(key);
      store.delete(key);
    },
  };
}

function createHarness(initialNow = 1_700_000_000_000) {
  let now = initialNow;
  const db = createFakeD1();
  const kv = createFakeKv();
  const handler = createWorkerHandler({ now: () => now });

  const env = {
    DROP_DB: db,
    DROP_KV: kv,
    DROP_API_TOKEN: TEST_TOKEN,
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        return new Response(`asset:${pathname}`, { status: 200 });
      },
    },
  };

  async function api(path, init = {}, tokenOverride = TEST_TOKEN) {
    const headers = new Headers(init.headers || {});
    if (tokenOverride !== null && !headers.has("Authorization") && !headers.has("X-Drop-Token")) {
      headers.set("Authorization", `Bearer ${tokenOverride}`);
    }
    const req = new Request(`https://drop.example.com${path}`, {
      ...init,
      headers,
    });
    return handler.fetch(req, env);
  }

  return {
    db,
    kv,
    env,
    handler,
    api,
    setNow(value) {
      now = value;
    },
    advanceMs(delta) {
      now += delta;
    },
  };
}

test("enforces auth on /api/* (503 when unconfigured, 401 on missing/bad token) and delegates non-api assets", async () => {
  const { api, env, handler } = createHarness();

  const noTokenRes = await api("/api/health", {}, null);
  assert.equal(noTokenRes.status, 401);
  assert.equal(noTokenRes.headers.get("cache-control"), "no-store");
  assert.match(noTokenRes.headers.get("content-type") || "", /application\/json/);

  const badTokenRes = await api("/api/health", {}, "wrong-token");
  assert.equal(badTokenRes.status, 401);

  const missingServerEnv = { ...env, DROP_API_TOKEN: "" };
  const unconfiguredRes = await handler.fetch(
    new Request("https://drop.example.com/api/health", {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    }),
    missingServerEnv,
  );
  assert.equal(unconfiguredRes.status, 503);

  const assetRes = await handler.fetch(
    new Request("https://drop.example.com/index.html"),
    env,
  );
  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), "asset:/index.html");

  const noAssetsRes = await handler.fetch(
    new Request("https://drop.example.com/index.html"),
    { ...env, ASSETS: undefined },
  );
  assert.equal(noAssetsRes.status, 404);
});

test("POST /api/items handles Douyin copy + multipart cover image and serves /api/queue and /api/items/:id/cover", async () => {
  const { api } = createHarness();

  const coverBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const form = new FormData();
  form.append(
    "text",
    "8.46 复@制打开抖音，看看【极简桌面改造】 https://v.douyin.com/iAbC123/，点击链接直接打开",
  );
  form.append(
    "cover",
    new Blob([coverBytes], { type: "image/png" }),
    "cover.png",
  );

  const createRes = await api("/api/items", { method: "POST", body: form });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get("cache-control"), "no-store");
  assert.match(
    createRes.headers.get("content-type") || "",
    /application\/json;\s*charset=utf-8/i,
  );

  const { item } = await createRes.json();
  assert.equal(item.kind, "link");
  assert.equal(item.platform, "douyin");
  assert.equal(item.url, "https://v.douyin.com/iAbC123/");
  assert.match(item.title, /极简桌面改造/);
  assert.equal(item.status, "pending");
  assert.equal(item.hasCoverChunk, true);
  assert.equal(item.coverMime, "image/png");

  const queueRes = await api("/api/queue");
  assert.equal(queueRes.status, 200);
  const queueData = await queueRes.json();
  assert.equal(queueData.items.length, 1);
  assert.equal(queueData.items[0].id, item.id);
  assert.deepEqual(queueData.items[0].chunks, []);

  const coverRes = await api(`/api/items/${item.id}/cover`);
  assert.equal(coverRes.status, 200);
  assert.equal(coverRes.headers.get("content-type"), "image/png");
  const gotCover = new Uint8Array(await coverRes.arrayBuffer());
  assert.deepEqual(Array.from(gotCover), Array.from(coverBytes));

  const missingCover = await api("/api/items/non-existent/cover");
  assert.equal(missingCover.status, 404);
});

test("POST /api/items multipart direct image upload (<=15 MiB) stores chunk 0 and serves /api/items/:id/chunks/0", async () => {
  const { api } = createHarness();

  const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 10, 20, 30, 40]);
  const form = new FormData();
  form.append(
    "file",
    new Blob([imgBytes], { type: "image/jpeg" }),
    "desk-setup.jpg",
  );

  const createRes = await api("/api/items", { method: "POST", body: form });
  assert.equal(createRes.status, 201);
  const { item } = await createRes.json();
  assert.equal(item.kind, "image");
  assert.equal(item.status, "pending");
  assert.equal(item.totalChunks, 1);
  assert.equal(item.totalBytes, imgBytes.byteLength);

  const queueRes = await api("/api/queue");
  const queueData = await queueRes.json();
  assert.equal(queueData.items.length, 1);
  assert.deepEqual(queueData.items[0].chunks, [
    {
      index: 0,
      byteLength: imgBytes.byteLength,
      sha256: sha256Hex(imgBytes),
    },
  ]);

  const chunkRes = await api(`/api/items/${item.id}/chunks/0`);
  assert.equal(chunkRes.status, 200);
  assert.equal(chunkRes.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    chunkRes.headers.get("content-length"),
    String(imgBytes.byteLength),
  );
  const gotChunk = new Uint8Array(await chunkRes.arrayBuffer());
  assert.deepEqual(Array.from(gotChunk), Array.from(imgBytes));
});

test("chunked upload flow: init -> PUT chunks (422 bad sha, idempotent retry) -> complete -> queue -> download -> ack clears KV and resets usedBytes", async () => {
  const { api, kv } = createHarness();

  const chunk0 = new Uint8Array(1024).fill(0x11);
  const chunk1 = new Uint8Array(500).fill(0x22);
  const totalBytes = chunk0.byteLength + chunk1.byteLength;

  const initRes = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "demo.mp4",
      mimeType: "video/mp4",
      totalBytes,
      chunkSize: 1024,
    }),
  });
  assert.equal(initRes.status, 201);
  const initData = await initRes.json();
  assert.equal(initData.chunkSize, 1024);
  assert.equal(initData.totalChunks, 2);
  assert.equal(initData.item.status, "uploading");
  const itemId = initData.item.id;

  // Before upload completes, item is not in pending queue, and complete fails with 400
  const prematureComplete = await api(`/api/items/${itemId}/complete`, {
    method: "POST",
  });
  assert.equal(prematureComplete.status, 400);

  // Bad SHA-256 returns 422
  const badShaRes = await api(`/api/items/${itemId}/chunks/0`, {
    method: "PUT",
    headers: {
      "X-Chunk-Sha256": "0".repeat(64),
    },
    body: chunk0,
  });
  assert.equal(badShaRes.status, 422);

  // Put chunk 0
  const put0Res = await api(`/api/items/${itemId}/chunks/0`, {
    method: "PUT",
    headers: { "X-Chunk-Sha256": sha256Hex(chunk0) },
    body: chunk0,
  });
  assert.equal(put0Res.status, 200);
  const put0Json = await put0Res.json();
  assert.equal(put0Json.ok, true);
  assert.equal(put0Json.itemId, itemId);
  assert.equal(put0Json.index, 0);
  assert.equal(put0Json.byteLength, chunk0.byteLength);
  assert.equal(put0Json.sha256, sha256Hex(chunk0));

  // Idempotent retry of chunk 0 must NOT double-count usedBytes
  const retry0Res = await api(`/api/items/${itemId}/chunks/0`, {
    method: "PUT",
    headers: { "X-Chunk-Sha256": sha256Hex(chunk0) },
    body: chunk0,
  });
  assert.equal(retry0Res.status, 200);

  const healthDuringUpload = await (await api("/api/health")).json();
  assert.equal(healthDuringUpload.usedBytes, totalBytes);
  assert.equal(healthDuringUpload.pendingCount, 0);

  // Put chunk 1
  const put1Res = await api(`/api/items/${itemId}/chunks/1`, {
    method: "PUT",
    headers: { "X-Chunk-Sha256": sha256Hex(chunk1) },
    body: chunk1,
  });
  assert.equal(put1Res.status, 200);

  // Complete upload (and verify idempotent second complete call)
  const completeRes = await api(`/api/items/${itemId}/complete`, {
    method: "POST",
  });
  assert.equal(completeRes.status, 200);
  const completed = await completeRes.json();
  assert.equal(completed.item.status, "pending");

  const completeAgain = await api(`/api/items/${itemId}/complete`, {
    method: "POST",
  });
  assert.equal(completeAgain.status, 200);
  assert.equal((await completeAgain.json()).item.status, "pending");

  // Queue contains the completed item with ordered chunks
  const queueData = await (await api("/api/queue")).json();
  assert.equal(queueData.items.length, 1);
  assert.deepEqual(queueData.items[0].chunks, [
    { index: 0, byteLength: chunk0.byteLength, sha256: sha256Hex(chunk0) },
    { index: 1, byteLength: chunk1.byteLength, sha256: sha256Hex(chunk1) },
  ]);

  // Download chunks
  const got0 = new Uint8Array(
    await (await api(`/api/items/${itemId}/chunks/0`)).arrayBuffer(),
  );
  const got1 = new Uint8Array(
    await (await api(`/api/items/${itemId}/chunks/1`)).arrayBuffer(),
  );
  assert.deepEqual(Array.from(got0), Array.from(chunk0));
  assert.deepEqual(Array.from(got1), Array.from(chunk1));
  assert.equal(kv.store.size, 2);

  // ACK clears KV chunks, marks synced, resets usedBytes to 0, keeps item in /api/recent
  const ackRes = await api(`/api/items/${itemId}/ack`, { method: "POST" });
  assert.equal(ackRes.status, 200);
  const ackJson = await ackRes.json();
  assert.equal(ackJson.ok, true);
  assert.equal(ackJson.item.status, "synced");
  assert.equal(kv.store.size, 0);

  const healthAfterAck = await (await api("/api/health")).json();
  assert.equal(healthAfterAck.pendingCount, 0);
  assert.equal(healthAfterAck.usedBytes, 0);

  const recentJson = await (await api("/api/recent")).json();
  assert.equal(recentJson.items.length, 1);
  assert.equal(recentJson.items[0].status, "synced");
  assert.equal(recentJson.usedBytes, 0);
});

test("enforces 250 MB single-file limit (413), 850 MB quota limit (507), and lazy >72h expiry cleanup", async () => {
  const { api, advanceMs, kv } = createHarness();

  // > 262,144,000 bytes returns 413
  const overMaxRes = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "huge.mp4",
      mimeType: "video/mp4",
      totalBytes: LIMITS.MAX_VIDEO_BYTES + 1,
    }),
  });
  assert.equal(overMaxRes.status, 413);

  // Reserve 3 x 250 MB = 750,000,000 bytes
  for (let i = 0; i < 3; i += 1) {
    const res = await api("/api/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "chunked",
        kind: "video",
        filename: `part-${i}.mp4`,
        mimeType: "video/mp4",
        totalBytes: 250_000_000,
      }),
    });
    assert.equal(res.status, 201);
  }

  // Next 200 MB pushes total to 950,000,000 > 891,289,600 -> 507
  const overQuotaRes = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "overflow.mp4",
      mimeType: "video/mp4",
      totalBytes: 200_000_000,
    }),
  });
  assert.equal(overQuotaRes.status, 507);
  const overQuotaBody = await overQuotaRes.json();
  assert.match(overQuotaBody.error, /请先打开电脑同步清理/);

  // Also put a small direct text item to verify expiry clears everything
  const textRes = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "待同步笔记内容" }),
  });
  assert.equal(textRes.status, 201);

  // Advance > 72 hours
  advanceMs(LIMITS.PENDING_TTL_MS + 1000);

  const healthAfterExpiry = await (await api("/api/health")).json();
  assert.equal(healthAfterExpiry.usedBytes, 0);
  assert.equal(healthAfterExpiry.pendingCount, 0);
  assert.equal(kv.store.size, 0);

  // Now quota is free again
  const afterExpiryInit = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "fresh.mp4",
      mimeType: "video/mp4",
      totalBytes: 200_000_000,
    }),
  });
  assert.equal(afterExpiryInit.status, 201);
});

test("DELETE /api/items/:id removes item, deletes KV chunks/cover, and frees quota", async () => {
  const { api, kv } = createHarness();

  const imgBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const form = new FormData();
  form.append("file", new Blob([imgBytes], { type: "image/png" }), "shot.png");

  const createRes = await api("/api/items", { method: "POST", body: form });
  assert.equal(createRes.status, 201);
  const { item } = await createRes.json();

  assert.equal(kv.store.size, 1);
  assert.equal((await (await api("/api/health")).json()).usedBytes, 6);

  const delRes = await api(`/api/items/${item.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.ok, true);
  assert.equal(delData.id, item.id);

  assert.equal(kv.store.size, 0);
  const health = await (await api("/api/health")).json();
  assert.equal(health.usedBytes, 0);
  assert.equal(health.pendingCount, 0);

  const delMissing = await api(`/api/items/${item.id}`, { method: "DELETE" });
  assert.equal(delMissing.status, 404);
});

test("enforces multipart direct 15 MiB limit, supports video multipart + link with file-as-cover, and expires synced items after 24h", async () => {
  const { api, advanceMs } = createHarness();

  // > 15 MiB direct multipart upload returns 413
  const tooLarge = new Uint8Array(LIMITS.MAX_DIRECT_BYTES + 1);
  const largeForm = new FormData();
  largeForm.append(
    "file",
    new Blob([tooLarge], { type: "video/mp4" }),
    "too-large.mp4",
  );
  const largeRes = await api("/api/items", { method: "POST", body: largeForm });
  assert.equal(largeRes.status, 413);

  // Small video multipart upload sets kind = 'video'
  const smallVideo = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const videoForm = new FormData();
  videoForm.append(
    "file",
    new Blob([smallVideo], { type: "video/mp4" }),
    "clip.mp4",
  );
  const videoRes = await api("/api/items", { method: "POST", body: videoForm });
  assert.equal(videoRes.status, 201);
  const { item: videoItem } = await videoRes.json();
  assert.equal(videoItem.kind, "video");
  assert.equal(videoItem.totalChunks, 1);

  // Link + `file` image (<= 5 MiB) stores as link + cover
  const thumb = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const linkForm = new FormData();
  linkForm.append("url", "https://b23.tv/BV1xx411c7mD");
  linkForm.append("file", new Blob([thumb], { type: "image/jpeg" }), "thumb.jpg");
  const linkRes = await api("/api/items", { method: "POST", body: linkForm });
  assert.equal(linkRes.status, 201);
  const { item: linkItem } = await linkRes.json();
  assert.equal(linkItem.kind, "link");
  assert.equal(linkItem.platform, "bilibili");
  assert.equal(linkItem.hasCoverChunk, true);

  // ACK the link item, verify it stays in /api/recent, then advance >24h and verify cleanup
  const ackRes = await api(`/api/items/${linkItem.id}/ack`, { method: "POST" });
  assert.equal(ackRes.status, 200);
  const recentBefore = await (await api("/api/recent")).json();
  assert.equal(recentBefore.items.length, 2);

  advanceMs(LIMITS.SYNCED_TTL_MS + 1000);
  const recentAfter = await (await api("/api/recent")).json();
  // Synced link item (>24h) expired; pending video item (<72h) remains
  assert.equal(recentAfter.items.length, 1);
  assert.equal(recentAfter.items[0].id, videoItem.id);
});

test("cleanupExpired deletes >60 expired chunks in D1 without calling kv.delete (stays under 50-subrequest limit) and caps D1 cleanup at 50 items per invocation", async () => {
  const { api, db, kv, advanceMs } = createHarness();

  // Create 3 items of 25 chunks each = 75 chunks total (> 50 CF Free subrequest limit)
  const chunkBytes = new Uint8Array(1024).fill(0x5a);
  const chunkSha = sha256Hex(chunkBytes);

  for (let i = 0; i < 3; i += 1) {
    const initRes = await api("/api/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "chunked",
        kind: "video",
        filename: `expired-${i}.mp4`,
        mimeType: "video/mp4",
        totalBytes: 25 * 1024,
        chunkSize: 1024,
      }),
    });
    assert.equal(initRes.status, 201);
    const { item } = await initRes.json();

    for (let idx = 0; idx < 25; idx += 1) {
      const putRes = await api(`/api/items/${item.id}/chunks/${idx}`, {
        method: "PUT",
        headers: { "X-Chunk-Sha256": chunkSha },
        body: chunkBytes,
      });
      assert.equal(putRes.status, 200);
    }
    const completeRes = await api(`/api/items/${item.id}/complete`, {
      method: "POST",
    });
    assert.equal(completeRes.status, 200);
  }

  assert.equal(kv.store.size, 75);
  kv.deleteCalls.length = 0;

  // Fail loudly if cleanupExpired attempts any KV deletes on already-expired rows
  const origDelete = kv.delete;
  kv.delete = async (key) => {
    throw new Error(`cleanupExpired must not call kv.delete(${key})`);
  };

  advanceMs(LIMITS.PENDING_TTL_MS + 1000);

  const healthRes = await api("/api/health");
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.pendingCount, 0);
  assert.equal(health.usedBytes, 0);
  assert.equal(kv.deleteCalls.length, 0);

  const remainingItems = db.sqlite
    .prepare("SELECT COUNT(*) AS c FROM cloud_items")
    .get().c;
  const remainingChunks = db.sqlite
    .prepare("SELECT COUNT(*) AS c FROM cloud_chunks")
    .get().c;
  assert.equal(remainingItems, 0);
  assert.equal(remainingChunks, 0);

  kv.delete = origDelete;

  // Also verify LIMIT 50 batch cap when >50 expired items exist at once
  const insertStmt = db.sqlite.prepare(
    `INSERT INTO cloud_items (
      id, kind, status, total_bytes, chunk_size, total_chunks,
      has_cover_chunk, created_at, expires_at
    ) VALUES (?, 'text', 'pending', 0, 0, 0, 0, 1000, 2000)`,
  );
  for (let i = 0; i < 55; i += 1) {
    insertStmt.run(`batch-exp-${i}`);
  }
  const firstHealth = await api("/api/health");
  assert.equal(firstHealth.status, 200);
  assert.equal(
    db.sqlite.prepare("SELECT COUNT(*) AS c FROM cloud_items").get().c,
    5,
  );
  const secondHealth = await api("/api/health");
  assert.equal(secondHealth.status, 200);
  assert.equal(
    db.sqlite.prepare("SELECT COUNT(*) AS c FROM cloud_items").get().c,
    0,
  );
});

test("mode: 'chunked' rejects totalChunks > 40 with 400 while allowing small chunkSize when totalChunks <= 40", async () => {
  const { api } = createHarness();

  const tooManyChunks = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "tiny-chunks.mp4",
      mimeType: "video/mp4",
      totalBytes: 41 * 1024,
      chunkSize: 1024,
    }),
  });
  assert.equal(tooManyChunks.status, 400);
  const errBody = await tooManyChunks.json();
  assert.match(errBody.error, /40|chunks/i);

  const hugeTinyChunk = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "huge-tiny-chunks.mp4",
      mimeType: "video/mp4",
      totalBytes: 250_000_000,
      chunkSize: 1024,
    }),
  });
  assert.equal(hugeTinyChunk.status, 400);

  const exactMaxChunks = await api("/api/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "chunked",
      kind: "video",
      filename: "exact-40.mp4",
      mimeType: "video/mp4",
      totalBytes: 40 * 1024,
      chunkSize: 1024,
    }),
  });
  assert.equal(exactMaxChunks.status, 201);
  const okBody = await exactMaxChunks.json();
  assert.equal(okBody.totalChunks, 40);
});

test("DELETE /api/items/:id skips kv.delete when item is already synced", async () => {
  const { api, kv } = createHarness();

  const imgBytes = new Uint8Array([1, 2, 3, 4]);
  const form = new FormData();
  form.append("file", new Blob([imgBytes], { type: "image/png" }), "synced.png");

  const createRes = await api("/api/items", { method: "POST", body: form });
  assert.equal(createRes.status, 201);
  const { item } = await createRes.json();

  const ackRes = await api(`/api/items/${item.id}/ack`, { method: "POST" });
  assert.equal(ackRes.status, 200);
  assert.equal(kv.deleteCalls.length, 1);

  kv.deleteCalls.length = 0;
  kv.delete = async (key) => {
    throw new Error(`DELETE on synced item must not call kv.delete(${key})`);
  };

  const delRes = await api(`/api/items/${item.id}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(kv.deleteCalls.length, 0);

  const recentJson = await (await api("/api/recent")).json();
  assert.equal(recentJson.items.length, 0);
});

test("one-time 90s pairing API: /api/pair/create requires auth; /api/pair/claim succeeds once without auth, rejects replay/expiry/malformed", async () => {
  const { api, env, handler, advanceMs } = createHarness(1_700_000_000_000);

  // (1) /api/pair/create requires Bearer auth
  const unauthCreate = await api("/api/pair/create", { method: "POST" }, null);
  assert.equal(unauthCreate.status, 401);

  const badAuthCreate = await api(
    "/api/pair/create",
    { method: "POST" },
    "wrong-token",
  );
  assert.equal(badAuthCreate.status, 401);

  // Valid /api/pair/create returns 201 { code, expiresAt, ttlSec: 90 }
  const createRes = await api("/api/pair/create", { method: "POST" });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get("cache-control"), "no-store");
  const created = await createRes.json();
  assert.match(created.code, /^[a-f0-9]{48}$/);
  assert.equal(created.ttlSec, 90);
  assert.equal(created.expiresAt, 1_700_000_090_000);

  // Non-POST /api/pair/claim is NOT exempt from auth
  const getClaimRes = await api("/api/pair/claim", { method: "GET" }, null);
  assert.equal(getClaimRes.status, 401);

  // (2) /api/pair/claim works ONCE without auth and returns token with cache-control: no-store
  const claimRes = await api(
    "/api/pair/claim",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: created.code }),
    },
    null,
  );
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.headers.get("cache-control"), "no-store");
  const claimJson = await claimRes.json();
  assert.equal(claimJson.ok, true);
  assert.equal(claimJson.token, TEST_TOKEN);

  // (3) Second claim with same code returns 401
  const replayRes = await api(
    "/api/pair/claim",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: created.code }),
    },
    null,
  );
  assert.equal(replayRes.status, 401);
  const replayJson = await replayRes.json();
  assert.match(replayJson.error, /配对码无效或已过期/);

  // (4) Expired (>90s) code returns 401
  const createRes2 = await api("/api/pair/create", { method: "POST" });
  assert.equal(createRes2.status, 201);
  const created2 = await createRes2.json();
  advanceMs(90_000); // exact expiry boundary (expires_at > now is false when now === expires_at)
  const expiredRes = await api(
    "/api/pair/claim",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: created2.code }),
    },
    null,
  );
  assert.equal(expiredRes.status, 401);

  // (5) Malformed code returns 400/401
  for (const badCode of ["", "short", "ZZZZ".repeat(12), "A".repeat(48), "a".repeat(65)]) {
    const badRes = await api(
      "/api/pair/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: badCode }),
      },
      null,
    );
    assert.ok(
      badRes.status === 400 || badRes.status === 401,
      `Expected 400 or 401 for malformed code ${JSON.stringify(badCode)}, got ${badRes.status}`,
    );
  }

  // Invalid JSON body returns 400
  const invalidJsonRes = await api(
    "/api/pair/claim",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    },
    null,
  );
  assert.equal(invalidJsonRes.status, 400);

  // Missing env.DROP_API_TOKEN returns 503 even on /api/pair/claim
  const unconfiguredClaim = await handler.fetch(
    new Request("https://drop.example.com/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "a".repeat(48) }),
    }),
    { ...env, DROP_API_TOKEN: "" },
  );
  assert.equal(unconfiguredClaim.status, 503);
});


// ---------- v1.1.0: direction + download tickets ----------

const JSON_POST = { "content-type": "application/json" };

async function createChunkedItem(h, { direction, kind = "file", mimeType, filename, chunks }) {
  const totalBytes = chunks.reduce((n, c) => n + c.length, 0);
  const res = await h.api("/api/items", {
    method: "POST",
    headers: JSON_POST,
    body: JSON.stringify({
      mode: "chunked",
      kind,
      direction,
      filename,
      mimeType,
      totalBytes,
      chunkSize: chunks[0].length,
    }),
  });
  assert.equal(res.status, 201);
  const { item } = await res.json();
  for (let i = 0; i < chunks.length; i += 1) {
    const put = await h.api(`/api/items/${item.id}/chunks/${i}`, {
      method: "PUT",
      body: chunks[i],
    });
    assert.equal(put.status, 200);
  }
  const done = await h.api(`/api/items/${item.id}/complete`, { method: "POST" });
  assert.equal(done.status, 200);
  return item;
}

async function getTicket(h, id) {
  const res = await h.api(`/api/items/${id}/download-ticket`, { method: "POST" });
  assert.equal(res.status, 200);
  return await res.json();
}

test("direction: queue/recent isolate by direction, default stays phone_to_pc, invalid -> 400", async () => {
  const h = createHarness();
  const post = (body) =>
    h.api("/api/items", { method: "POST", headers: JSON_POST, body: JSON.stringify(body) });

  const legacy = await (await post({ text: "hello legacy" })).json();
  assert.equal(legacy.item.direction, "phone_to_pc");
  const out = await (await post({ text: "to phone", direction: "pc_to_phone" })).json();
  assert.equal(out.item.direction, "pc_to_phone");

  assert.equal((await post({ text: "x", direction: "sideways" })).status, 400);

  const defQueue = await (await h.api("/api/queue")).json();
  assert.deepEqual(defQueue.items.map((i) => i.id), [legacy.item.id]);
  const p2pQueue = await (await h.api("/api/queue?direction=phone_to_pc")).json();
  assert.deepEqual(p2pQueue.items.map((i) => i.id), [legacy.item.id]);
  const phoneQueue = await (await h.api("/api/queue?direction=pc_to_phone")).json();
  assert.deepEqual(phoneQueue.items.map((i) => i.id), [out.item.id]);
  assert.equal((await h.api("/api/queue?direction=bad")).status, 400);

  const recentDef = await (await h.api("/api/recent")).json();
  assert.deepEqual(recentDef.items.map((i) => i.id), [legacy.item.id]);
  const recentOut = await (await h.api("/api/recent?direction=pc_to_phone")).json();
  assert.deepEqual(recentOut.items.map((i) => i.id), [out.item.id]);
  const recentAll = await (await h.api("/api/recent?direction=all")).json();
  assert.equal(recentAll.items.length, 2);
  assert.equal((await h.api("/api/recent?direction=bad")).status, 400);
});

test("kind file: multipart pc_to_phone pdf and chunked file; invalid multipart direction -> 400", async () => {
  const h = createHarness();
  const form = new FormData();
  form.set("direction", "pc_to_phone");
  form.set("file", new File([new Uint8Array([1, 2, 3])], "a.pdf", { type: "application/pdf" }));
  const res = await h.api("/api/items", { method: "POST", body: form });
  assert.equal(res.status, 201);
  const { item } = await res.json();
  assert.equal(item.kind, "file");
  assert.equal(item.direction, "pc_to_phone");

  const form2 = new FormData();
  form2.set("kind", "file");
  form2.set("file", new File([new Uint8Array([9])], "b.zip", { type: "application/zip" }));
  const res2 = await h.api("/api/items", { method: "POST", body: form2 });
  assert.equal((await res2.json()).item.kind, "file");

  const form3 = new FormData();
  form3.set("direction", "nope");
  form3.set("file", new File([new Uint8Array([9])], "c.zip", { type: "application/zip" }));
  assert.equal((await h.api("/api/items", { method: "POST", body: form3 })).status, 400);

  const chunked = await createChunkedItem(h, {
    direction: "pc_to_phone",
    mimeType: "application/zip",
    filename: "z.zip",
    chunks: [new Uint8Array(4).fill(1), new Uint8Array(2).fill(2)],
  });
  assert.equal(chunked.kind, "file");
  assert.equal(chunked.direction, "pc_to_phone");
});

test("download-ticket + 3-chunk pc_to_phone download without Bearer streams exact bytes and headers", async () => {
  const h = createHarness();
  const chunks = [
    new Uint8Array(8).fill(7),
    new Uint8Array(8).fill(8),
    new Uint8Array(5).fill(9),
  ];
  const item = await createChunkedItem(h, {
    direction: "pc_to_phone",
    mimeType: "application/pdf",
    filename: "报告 v1.pdf",
    chunks,
  });

  const t = await getTicket(h, item.id);
  assert.equal(t.ok, true);
  assert.equal(t.expiresAt, 1_700_000_000_000 + 60_000);
  assert.match(t.ticket, /^\d+\.[a-f0-9]{64}$/);
  assert.equal(t.downloadPath, `/api/items/${item.id}/download?dt=${t.ticket}`);
  assert.equal(t.inlinePath, `${t.downloadPath}&inline=1`);

  const res = await h.api(t.downloadPath, {}, null);
  assert.equal(res.status, 200);
  const got = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...got], chunks.flatMap((c) => [...c]));
  assert.equal(res.headers.get("content-length"), "21");
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const cd = res.headers.get("content-disposition");
  assert.match(cd, /^attachment;/);
  assert.match(cd, /filename\*=UTF-8''%E6%8A%A5%E5%91%8A%20v1\.pdf/);

  const inline = await h.api(t.inlinePath, {}, null);
  assert.match(inline.headers.get("content-disposition"), /^inline;/);
  await inline.arrayBuffer();

  // Bearer still works without dt
  const bearer = await h.api(`/api/items/${item.id}/download`);
  assert.equal(bearer.status, 200);
  await bearer.arrayBuffer();

  // ticket for unknown item
  const missing = await h.api("/api/items/nope/download-ticket", { method: "POST" });
  assert.equal(missing.status, 404);
  // ticket requires Bearer
  const noAuth = await h.api(`/api/items/${item.id}/download-ticket`, { method: "POST" }, null);
  assert.equal(noAuth.status, 401);
});

test("download rejects missing, expired, tampered and cross-item tickets with 401", async () => {
  const h = createHarness();
  const a = await createChunkedItem(h, {
    direction: "pc_to_phone",
    mimeType: "application/zip",
    filename: "a.zip",
    chunks: [new Uint8Array(3).fill(1)],
  });
  const b = await createChunkedItem(h, {
    direction: "pc_to_phone",
    mimeType: "application/zip",
    filename: "b.zip",
    chunks: [new Uint8Array(3).fill(2)],
  });
  const t = await getTicket(h, a.id);

  assert.equal((await h.api(`/api/items/${a.id}/download`, {}, null)).status, 401);

  const tampered = t.ticket.slice(0, -1) + (t.ticket.endsWith("0") ? "1" : "0");
  assert.equal((await h.api(`/api/items/${a.id}/download?dt=${tampered}`, {}, null)).status, 401);

  assert.equal((await h.api(`/api/items/${b.id}/download?dt=${t.ticket}`, {}, null)).status, 401);

  h.advanceMs(60_001);
  assert.equal((await h.api(`/api/items/${a.id}/download?dt=${t.ticket}`, {}, null)).status, 401);
});

test("download serves svg/html with inline=1 as attachment octet-stream", async () => {
  const h = createHarness();
  for (const [mime, name] of [
    ["image/svg+xml", "x.svg"],
    ["text/html", "x.html"],
  ]) {
    const item = await createChunkedItem(h, {
      direction: "pc_to_phone",
      mimeType: mime,
      filename: name,
      chunks: [new TextEncoder().encode("<script>1</script>")],
    });
    const t = await getTicket(h, item.id);
    const res = await h.api(t.inlinePath, {}, null);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    assert.match(res.headers.get("content-disposition"), /^attachment;/);
    await res.arrayBuffer();
  }
});

test("ack on pc_to_phone clears KV chunks and usedBytes returns to 0; download then 404", async () => {
  const h = createHarness();
  const item = await createChunkedItem(h, {
    direction: "pc_to_phone",
    mimeType: "application/zip",
    filename: "a.zip",
    chunks: [new Uint8Array(6).fill(1), new Uint8Array(6).fill(2)],
  });
  const before = await (await h.api("/api/health")).json();
  assert.equal(before.usedBytes, 12);
  const t = await getTicket(h, item.id);

  const ack = await h.api(`/api/items/${item.id}/ack`, { method: "POST" });
  assert.equal(ack.status, 200);
  assert.equal([...h.kv.store.keys()].filter((k) => k.startsWith("chunk:")).length, 0);
  const after = await (await h.api("/api/health")).json();
  assert.equal(after.usedBytes, 0);

  assert.equal((await h.api(t.downloadPath, {}, null)).status, 404);
  const again = await h.api(`/api/items/${item.id}/download-ticket`, { method: "POST" });
  assert.equal(again.status, 409);
});
