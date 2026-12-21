import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  LIMITS,
  claimPairCode,
  computeBufferSha256Hex,
  detectShareInfo,
  inferMediaKind,
  uploadDirectItem,
  uploadFileInChunks,
} from "../public/uploader.js";

function nodeSha256Hex(uint8) {
  return createHash("sha256").update(uint8).digest("hex");
}

function fillPattern(start, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    const pos = start + i;
    out[i] = (pos * 31 + (pos >>> 8)) & 0xff;
  }
  return out;
}

/**
 * Virtual file whose whole-file `.arrayBuffer()` throws to enforce iOS Safari
 * slice-only memory hygiene.
 */
function createVirtualSliceOnlyFile({
  size,
  name = "sample.mov",
  type = "video/quicktime",
}) {
  const sliceCalls = [];
  return {
    size,
    name,
    type,
    sliceCalls,
    async arrayBuffer() {
      throw new Error(
        "FORBIDDEN: full file.arrayBuffer() must never be called on large files",
      );
    },
    slice(start = 0, end = size) {
      const clampedStart = Math.max(0, Math.min(start, size));
      const clampedEnd = Math.max(clampedStart, Math.min(end, size));
      sliceCalls.push([clampedStart, clampedEnd]);
      const length = clampedEnd - clampedStart;
      return {
        size: length,
        async arrayBuffer() {
          return fillPattern(clampedStart, length).buffer;
        },
      };
    },
  };
}

test("computeBufferSha256Hex matches Node crypto SHA-256", async () => {
  const sample = new Uint8Array([0x44, 0x65, 0x73, 0x6b, 0x74, 0x6f, 0x70]);
  const actual = await computeBufferSha256Hex(sample.buffer);
  assert.equal(actual, nodeSha256Hex(sample));
});

test("uploadFileInChunks splits a 20 MiB file into 8+8+4 MiB slices without calling file.arrayBuffer()", async () => {
  const totalBytes = 20 * 1024 * 1024;
  const file = createVirtualSliceOnlyFile({
    size: totalBytes,
    name: "trip-4k.mov",
    type: "video/quicktime",
  });

  const requests = [];
  const uploadedByIndex = new Map();
  const progressEvents = [];

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    requests.push({ pathname: parsed.pathname, method, headers: init.headers });

    if (parsed.pathname === "/api/items" && method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.mode, "chunked");
      assert.equal(body.kind, "video");
      assert.equal(body.filename, "trip-4k.mov");
      assert.equal(body.mimeType, "video/quicktime");
      assert.equal(body.totalBytes, totalBytes);
      assert.equal(body.chunkSize, LIMITS.CHUNK_SIZE);

      return new Response(
        JSON.stringify({
          item: {
            id: "item-20m",
            kind: "video",
            status: "uploading",
            totalBytes,
            chunkSize: LIMITS.CHUNK_SIZE,
            totalChunks: 3,
          },
          chunkSize: LIMITS.CHUNK_SIZE,
          totalChunks: 3,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }

    const chunkMatch = parsed.pathname.match(
      /^\/api\/items\/item-20m\/chunks\/(\d+)$/,
    );
    if (chunkMatch && method === "PUT") {
      const index = Number(chunkMatch[1]);
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer secret-tok");
      assert.equal(headers.get("content-type"), "application/octet-stream");

      const bytes = new Uint8Array(init.body);
      const expectedSha = nodeSha256Hex(bytes);
      assert.equal(headers.get("x-chunk-sha256"), expectedSha);

      uploadedByIndex.set(index, {
        byteLength: bytes.byteLength,
        sha256: expectedSha,
      });

      return new Response(
        JSON.stringify({
          ok: true,
          itemId: "item-20m",
          index,
          byteLength: bytes.byteLength,
          sha256: expectedSha,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (parsed.pathname === "/api/items/item-20m/complete" && method === "POST") {
      return new Response(
        JSON.stringify({
          item: {
            id: "item-20m",
            kind: "video",
            status: "pending",
            totalBytes,
            totalChunks: 3,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    throw new Error(`Unexpected fetch: ${method} ${parsed.pathname}`);
  };

  const result = await uploadFileInChunks(file, {
    apiBase: "https://drop.example.com",
    token: "secret-tok",
    retryDelayMs: 0,
    fetchImpl,
    onProgress(event) {
      progressEvents.push(event);
    },
  });

  assert.deepEqual(file.sliceCalls, [
    [0, 8_388_608],
    [8_388_608, 16_777_216],
    [16_777_216, 20_971_520],
  ]);

  assert.equal(uploadedByIndex.get(0).byteLength, 8 * 1024 * 1024);
  assert.equal(uploadedByIndex.get(1).byteLength, 8 * 1024 * 1024);
  assert.equal(uploadedByIndex.get(2).byteLength, 4 * 1024 * 1024);

  assert.equal(result.item.id, "item-20m");
  assert.equal(result.item.status, "pending");
  assert.equal(result.uploadedChunks.length, 3);

  assert.ok(progressEvents.some((e) => e.phase === "init"));
  assert.ok(progressEvents.some((e) => e.phase === "uploading"));
  const last = progressEvents.at(-1);
  assert.equal(last.phase, "complete");
  assert.equal(last.percent, 100);
  assert.equal(last.uploadedBytes, totalBytes);
  assert.equal(last.totalBytes, totalBytes);
  assert.equal(requests.at(-1).pathname, "/api/items/item-20m/complete");
});

test("uploadFileInChunks automatically retries failed chunk PUT and supports resuming via err.resumeState", async () => {
  const totalBytes = 12 * 1024 * 1024;
  const file = createVirtualSliceOnlyFile({
    size: totalBytes,
    name: "retry-demo.mp4",
    type: "video/mp4",
  });

  let chunk1Attempts = 0;
  let completeCalls = 0;

  const flakyFetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = (init.method || "GET").toUpperCase();

    if (pathname === "/api/items" && method === "POST") {
      return Response.json(
        {
          item: { id: "item-retry", status: "uploading", totalBytes, totalChunks: 2 },
          chunkSize: LIMITS.CHUNK_SIZE,
          totalChunks: 2,
        },
        { status: 201 },
      );
    }

    if (pathname === "/api/items/item-retry/chunks/0" && method === "PUT") {
      return Response.json({ ok: true, index: 0 }, { status: 200 });
    }

    if (pathname === "/api/items/item-retry/chunks/1" && method === "PUT") {
      chunk1Attempts += 1;
      if (chunk1Attempts === 1) {
        throw new TypeError("Simulated transient socket drop");
      }
      return Response.json({ ok: true, index: 1 }, { status: 200 });
    }

    if (pathname === "/api/items/item-retry/complete" && method === "POST") {
      completeCalls += 1;
      return Response.json(
        { item: { id: "item-retry", status: "pending", totalBytes, totalChunks: 2 } },
        { status: 200 },
      );
    }

    throw new Error(`Unexpected call: ${method} ${pathname}`);
  };

  const res = await uploadFileInChunks(file, {
    apiBase: "https://drop.example.com",
    token: "tok",
    maxRetries: 3,
    retryDelayMs: 0,
    fetchImpl: flakyFetch,
  });

  assert.equal(chunk1Attempts, 2);
  assert.equal(completeCalls, 1);
  assert.equal(res.item.status, "pending");

  // Also verify exhausting retries attaches resumeState and allows resuming from chunk 1
  const resumedPutCalls = [];
  let failAllChunk1 = true;

  const failingThenResumableFetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = (init.method || "GET").toUpperCase();

    if (pathname === "/api/items" && method === "POST") {
      return Response.json(
        {
          item: { id: "item-resume", status: "uploading", totalBytes, totalChunks: 2 },
          chunkSize: LIMITS.CHUNK_SIZE,
          totalChunks: 2,
        },
        { status: 201 },
      );
    }

    const match = pathname.match(/^\/api\/items\/item-resume\/chunks\/(\d+)$/);
    if (match && method === "PUT") {
      const idx = Number(match[1]);
      resumedPutCalls.push(idx);
      if (idx === 1 && failAllChunk1) {
        return Response.json({ error: "Upstream 502" }, { status: 502 });
      }
      return Response.json({ ok: true, index: idx }, { status: 200 });
    }

    if (pathname === "/api/items/item-resume/complete" && method === "POST") {
      return Response.json(
        { item: { id: "item-resume", status: "pending", totalBytes, totalChunks: 2 } },
        { status: 200 },
      );
    }

    throw new Error(`Unexpected call: ${method} ${pathname}`);
  };

  let capturedError;
  try {
    await uploadFileInChunks(file, {
      apiBase: "https://drop.example.com",
      token: "tok",
      maxRetries: 1,
      retryDelayMs: 0,
      fetchImpl: failingThenResumableFetch,
    });
  } catch (err) {
    capturedError = err;
  }

  assert.ok(capturedError, "Expected upload to fail after exhausting retries");
  assert.ok(capturedError.resumeState, "Expected error.resumeState to be attached");
  assert.deepEqual(capturedError.resumeState.uploadedIndices, [0]);

  resumedPutCalls.length = 0;
  failAllChunk1 = false;
  const resumed = await uploadFileInChunks(file, {
    apiBase: "https://drop.example.com",
    token: "tok",
    retryDelayMs: 0,
    resumeState: capturedError.resumeState,
    fetchImpl: failingThenResumableFetch,
  });

  assert.deepEqual(resumedPutCalls, [1]);
  assert.equal(resumed.item.status, "pending");
});

test("uploadFileInChunks rejects >250 MB (251 MB) and empty files locally before any network request", async () => {
  let fetchCount = 0;
  const spyFetch = async () => {
    fetchCount += 1;
    throw new Error("Network should not be called");
  };

  const oversizedFile = createVirtualSliceOnlyFile({
    size: 251 * 1024 * 1024,
    name: "oversized.mp4",
    type: "video/mp4",
  });

  await assert.rejects(
    uploadFileInChunks(oversizedFile, {
      apiBase: "https://drop.example.com",
      token: "tok",
      fetchImpl: spyFetch,
    }),
    /250\s*MB/,
  );

  const emptyFile = createVirtualSliceOnlyFile({
    size: 0,
    name: "empty.mp4",
    type: "video/mp4",
  });

  await assert.rejects(
    uploadFileInChunks(emptyFile, {
      apiBase: "https://drop.example.com",
      token: "tok",
      fetchImpl: spyFetch,
    }),
  );

  assert.equal(fetchCount, 0);
  assert.equal(oversizedFile.sliceCalls.length, 0);
});

test("detectShareInfo identifies domestic platforms and uploadDirectItem enforces cover/direct limits", async () => {
  const douyin = detectShareInfo(
    "8.46 复@制打开抖音，看看【桌面改造】 https://v.douyin.com/iAbC123/，点击链接直接打开",
  );
  assert.equal(douyin.kind, "link");
  assert.equal(douyin.platform, "douyin");
  assert.equal(douyin.platformLabel, "抖音");
  assert.equal(douyin.url, "https://v.douyin.com/iAbC123/");

  const sph = detectShareInfo("https://weixin.qq.com/sph/AbCd123");
  assert.equal(sph.platform, "wechat_channel");
  assert.equal(sph.platformLabel, "微信视频号");

  const plain = detectShareInfo("记住明天买打印纸");
  assert.equal(plain.kind, "text");
  assert.equal(plain.platform, "");

  let fetchCalls = 0;
  const spyFetch = async () => {
    fetchCalls += 1;
    return Response.json({ error: "云端暂存空间已满，请先打开电脑同步清理" }, { status: 507 });
  };

  await assert.rejects(
    uploadDirectItem({
      text: "https://v.douyin.com/iAbC123/",
      cover: { size: LIMITS.MAX_COVER_BYTES + 1, name: "big.png", type: "image/png" },
      token: "tok",
      fetchImpl: spyFetch,
    }),
    /5\s*MB/,
  );
  assert.equal(fetchCalls, 0);

  await assert.rejects(
    uploadDirectItem({
      text: "hello",
      apiBase: "https://drop.example.com",
      token: "tok",
      fetchImpl: spyFetch,
    }),
    /空间已满/,
  );
  assert.equal(fetchCalls, 1);
});

test("claimPairCode posts to /api/pair/claim without Bearer header and preserves 401/503 error messages", async () => {
  const seen = [];
  const okRes = await claimPairCode({
    code: "a".repeat(48),
    apiBase: "https://drop.example.com/",
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ ok: true, token: "claimed-secret-tok" }, { status: 200 });
    },
  });
  assert.equal(okRes.token, "claimed-secret-tok");
  assert.equal(seen[0].url, "https://drop.example.com/api/pair/claim");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(new Headers(seen[0].init.headers).get("authorization"), null);

  await assert.rejects(
    claimPairCode({
      code: "a".repeat(48),
      fetchImpl: async () =>
        Response.json(
          { error: "配对码无效或已过期，请在电脑端重新点击扫码连接" },
          { status: 401 },
        ),
    }),
    /配对码无效或已过期/,
  );
});

test("inferMediaKind distinguishes video, image, and general file types cleanly", async () => {
  assert.equal(inferMediaKind({ name: "clip.mov", type: "video/quicktime" }), "video");
  assert.equal(inferMediaKind({ name: "photo.HEIC", type: "" }), "image");
  assert.equal(inferMediaKind({ name: "exam.html", type: "text/html" }), "file");
  assert.equal(inferMediaKind({ name: "notes.pdf", type: "" }), "file");

  let capturedKind = "";
  const pdfBlob = new Blob(["%PDF-1.4\n"], { type: "application/pdf" });
  pdfBlob.name = "handout.pdf";
  await uploadDirectItem({
    file: pdfBlob,
    token: "tok",
    apiBase: "https://drop.example.com",
    fetchImpl: async (_url, init) => {
      capturedKind = String(init.body.get("kind") || "");
      return Response.json({ item: { id: "f-1", kind: capturedKind } }, { status: 201 });
    },
  });
  assert.equal(capturedKind, "file");
});
