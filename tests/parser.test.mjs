import test from "node:test";
import assert from "node:assert/strict";

import {
  detectDomesticPlatform,
  extractCleanUrl,
  parseShareText,
} from "../worker/parser.js";
import {
  extractToken,
  safeTokenEquals,
  requireAuth,
} from "../worker/auth.js";
import {
  CHUNK_TTL_SECONDS,
  createKvChunkStorage,
} from "../worker/storage.js";

test("extracts clean Douyin URL from noisy Chinese share copy with trailing punctuation", () => {
  const raw =
    "8.46 复@制打开抖音，看看【极简桌面改造】 https://v.douyin.com/iAbC123/，点击链接直接打开";
  const parsed = parseShareText(raw);

  assert.equal(parsed.kind, "link");
  assert.equal(parsed.platform, "douyin");
  assert.equal(parsed.url, "https://v.douyin.com/iAbC123/");
  assert.match(parsed.title, /极简桌面改造/);
  assert.equal(parsed.textContent, raw);
});

test("extracts clean URL from multiline share copy with emoji and brackets", () => {
  const raw =
    "✨ 桌面好物推荐\n（快来看 https://www.xiaohongshu.com/explore/65a1b2c3?xsec_token=abc#top）\n复制后打开【小红书】查看精彩内容！";
  const parsed = parseShareText(raw);

  assert.equal(parsed.kind, "link");
  assert.equal(parsed.platform, "xiaohongshu");
  assert.equal(
    parsed.url,
    "https://www.xiaohongshu.com/explore/65a1b2c3?xsec_token=abc#top",
  );
  assert.match(parsed.title, /桌面好物推荐/);
});

test("extractCleanUrl strips trailing Chinese/ASCII punctuation while keeping valid URL structure", () => {
  assert.equal(
    extractCleanUrl("链接：「https://example.com/a/b?x=1&y=2」。"),
    "https://example.com/a/b?x=1&y=2",
  );
  assert.equal(
    extractCleanUrl("看看\"https://b23.tv/BV1xx411c7mD\"！"),
    "https://b23.tv/BV1xx411c7mD",
  );
  assert.equal(
    extractCleanUrl("Wiki: https://en.wikipedia.org/wiki/Markdown_(markup))，不错"),
    "https://en.wikipedia.org/wiki/Markdown_(markup)",
  );
  assert.equal(extractCleanUrl("没有网址的纯文本"), "");
});

test("detects Bilibili, Xiaohongshu, Kuaishou, WeChat Channels, WeChat Articles, and generic web", () => {
  assert.equal(detectDomesticPlatform("https://b23.tv/abc123"), "bilibili");
  assert.equal(
    detectDomesticPlatform("https://www.bilibili.com/video/BV1xx411c7mD"),
    "bilibili",
  );
  assert.equal(
    detectDomesticPlatform("http://xhslink.com/a/xyz987"),
    "xiaohongshu",
  );
  assert.equal(
    detectDomesticPlatform("https://www.xiaohongshu.com/discovery/item/123"),
    "xiaohongshu",
  );
  assert.equal(
    detectDomesticPlatform("https://v.kuaishou.com/k12345"),
    "kuaishou",
  );
  assert.equal(
    detectDomesticPlatform("https://www.kuaishou.com/short-video/3xabc"),
    "kuaishou",
  );
  assert.equal(
    detectDomesticPlatform("https://weixin.qq.com/sph/A1b2C3"),
    "wechat_channel",
  );
  assert.equal(
    detectDomesticPlatform("https://channels.weixin.qq.com/web/pages/feed"),
    "wechat_channel",
  );
  assert.equal(
    detectDomesticPlatform("https://mp.weixin.qq.com/s/abcdef"),
    "wechat_article",
  );
  assert.equal(detectDomesticPlatform("https://example.com/docs"), "web");
  assert.equal(detectDomesticPlatform(""), "");
  assert.equal(detectDomesticPlatform("not-a-url"), "");
});

test("treats plain text without URL as text item", () => {
  const raw = "明天 9 点去拿快递，取件码 42-1-809";
  const parsed = parseShareText(raw);

  assert.equal(parsed.kind, "text");
  assert.equal(parsed.url, "");
  assert.equal(parsed.platform, "");
  assert.equal(parsed.textContent, raw);
  assert.match(parsed.title, /明天 9 点去拿快递/);
});

test("extractToken, safeTokenEquals, and requireAuth handle Bearer, X-Drop-Token, 503, 401, and valid pass", async () => {
  const bearerReq = new Request("https://drop.example.com/api/health", {
    headers: { Authorization: "Bearer my-secret-token" },
  });
  assert.equal(extractToken(bearerReq), "my-secret-token");

  const headerReq = new Request("https://drop.example.com/api/health", {
    headers: { "X-Drop-Token": "alt-secret-token" },
  });
  assert.equal(extractToken(headerReq), "alt-secret-token");

  const emptyReq = new Request("https://drop.example.com/api/health");
  assert.equal(extractToken(emptyReq), "");

  assert.equal(await safeTokenEquals("secret-123", "secret-123"), true);
  assert.equal(await safeTokenEquals("secret-123", "secret-124"), false);
  assert.equal(await safeTokenEquals("secret-123", "secret-1234"), false);
  assert.equal(await safeTokenEquals("", "secret-123"), false);
  assert.equal(await safeTokenEquals("secret-123", ""), false);

  const res503 = await requireAuth(bearerReq, "");
  assert.ok(res503 instanceof Response);
  assert.equal(res503.status, 503);

  const res503Undefined = await requireAuth(bearerReq, undefined);
  assert.ok(res503Undefined instanceof Response);
  assert.equal(res503Undefined.status, 503);

  const res401 = await requireAuth(emptyReq, "my-secret-token");
  assert.ok(res401 instanceof Response);
  assert.equal(res401.status, 401);

  const res401Wrong = await requireAuth(headerReq, "my-secret-token");
  assert.ok(res401Wrong instanceof Response);
  assert.equal(res401Wrong.status, 401);

  const resOkBearer = await requireAuth(bearerReq, "my-secret-token");
  assert.equal(resOkBearer, null);

  const resOkHeader = await requireAuth(headerReq, "alt-secret-token");
  assert.equal(resOkHeader, null);
});

test("createKvChunkStorage puts, gets, and deletes chunks and cover without ever calling kv.list", async () => {
  assert.equal(CHUNK_TTL_SECONDS, 259200);

  const store = new Map();
  const putCalls = [];

  const fakeKv = {
    list() {
      throw new Error("kv.list() must NEVER be called");
    },
    async put(key, value, options) {
      putCalls.push({ key, options });
      const bytes =
        value instanceof ArrayBuffer
          ? value.slice(0)
          : Uint8Array.from(value).buffer;
      store.set(key, {
        value: bytes,
        metadata: options?.metadata ?? null,
      });
    },
    async get(key, type) {
      assert.equal(type, "arrayBuffer");
      const entry = store.get(key);
      return entry ? entry.value.slice(0) : null;
    },
    async getWithMetadata(key, type) {
      assert.equal(type, "arrayBuffer");
      const entry = store.get(key);
      if (!entry) {
        return { value: null, metadata: null };
      }
      return {
        value: entry.value.slice(0),
        metadata: entry.metadata,
      };
    },
    async delete(key) {
      store.delete(key);
    },
  };

  const storage = createKvChunkStorage(fakeKv);
  const chunk0 = new Uint8Array([1, 2, 3, 4]).buffer;
  const chunk1 = new Uint8Array([5, 6, 7]).buffer;
  const coverBytes = new Uint8Array([0xff, 0xd8, 0xff]).buffer;

  await storage.putChunk("item-1", 0, chunk0);
  await storage.putChunk("item-1", 1, chunk1);
  await storage.putCover("item-1", coverBytes, "image/jpeg");

  assert.equal(putCalls[0].key, "chunk:item-1:0");
  assert.equal(putCalls[0].options.expirationTtl, 259200);
  assert.equal(putCalls[1].key, "chunk:item-1:1");
  assert.equal(putCalls[1].options.expirationTtl, 259200);
  assert.equal(putCalls[2].key, "cover:item-1");
  assert.equal(putCalls[2].options.expirationTtl, 259200);
  assert.deepEqual(putCalls[2].options.metadata, {
    contentType: "image/jpeg",
  });

  const got0 = await storage.getChunk("item-1", 0);
  assert.deepEqual(Array.from(new Uint8Array(got0)), [1, 2, 3, 4]);
  assert.equal(await storage.getChunk("item-1", 99), null);

  const gotCover = await storage.getCover("item-1");
  assert.ok(gotCover !== null);
  assert.equal(gotCover.contentType, "image/jpeg");
  assert.deepEqual(Array.from(new Uint8Array(gotCover.bytes)), [0xff, 0xd8, 0xff]);
  assert.equal(await storage.getCover("missing-item"), null);

  await storage.deleteChunks("item-1", 2, false);
  assert.equal(await storage.getChunk("item-1", 0), null);
  assert.equal(await storage.getChunk("item-1", 1), null);
  assert.ok((await storage.getCover("item-1")) !== null);

  await storage.deleteChunks("item-1", 2, true);
  assert.equal(await storage.getCover("item-1"), null);
});
