import test from "node:test";
import assert from "node:assert/strict";

import {
  ackInboxItem,
  canInlinePreview,
  fetchInboxQueue,
  formatBytes,
  getInboxFileBadge,
  getInboxKindBadge,
  getUnreadCount,
  isSafeHttpUrl,
  requestDownloadTicket,
  resolveApiPath,
} from "../public/inbox.js";

test("formatBytes formats bytes, KB, and MB accurately", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1536, { compact: true }), "2 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatBytes(250 * 1024 * 1024), "250 MB");
});

test("isSafeHttpUrl allows only http: and https: URLs and rejects XSS/local schemes", () => {
  assert.equal(isSafeHttpUrl("https://drop.example.com/file"), true);
  assert.equal(isSafeHttpUrl("  http://example.com:8080/a?b=1  "), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("JAVASCRIPT:alert(1)"), false);
  assert.equal(isSafeHttpUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isSafeHttpUrl("vbscript:msgbox(1)"), false);
  assert.equal(isSafeHttpUrl("file:///etc/passwd"), false);
  assert.equal(isSafeHttpUrl("/relative/path"), false);
  assert.equal(isSafeHttpUrl(""), false);
  assert.equal(isSafeHttpUrl(null), false);
});

test("getUnreadCount counts pending pc_to_phone items and ignores non-arrays or synced items", () => {
  assert.equal(getUnreadCount(null), 0);
  assert.equal(getUnreadCount([]), 0);
  assert.equal(
    getUnreadCount([
      { id: "1", status: "pending" },
      { id: "2" },
      { id: "3", status: "synced" },
      null,
    ]),
    2,
  );
});

test("canInlinePreview allows safe image/video and rejects svg, html, file, text, link, and 0-chunk items", () => {
  assert.equal(
    canInlinePreview({ kind: "image", mimeType: "image/png", totalChunks: 1 }),
    true,
  );
  assert.equal(
    canInlinePreview({ kind: "image", mimeType: "image/jpeg; charset=utf-8", totalChunks: 1 }),
    true,
  );
  assert.equal(
    canInlinePreview({ kind: "video", mimeType: "video/mp4", totalChunks: 3 }),
    true,
  );
  assert.equal(
    canInlinePreview({ kind: "image", mimeType: "image/svg+xml", totalChunks: 1 }),
    false,
  );
  assert.equal(
    canInlinePreview({ kind: "image", filename: "xss.svg", mimeType: "", totalChunks: 1 }),
    false,
  );
  assert.equal(
    canInlinePreview({ kind: "image", mimeType: "text/html", totalChunks: 1 }),
    false,
  );
  assert.equal(
    canInlinePreview({ kind: "file", mimeType: "application/pdf", totalChunks: 1 }),
    false,
  );
  assert.equal(canInlinePreview({ kind: "text" }), false);
  assert.equal(canInlinePreview({ kind: "link", url: "https://example.com" }), false);
  assert.equal(
    canInlinePreview({ kind: "video", mimeType: "video/mp4", totalChunks: 0 }),
    false,
  );
});

test("getInboxKindBadge and getInboxFileBadge produce concise labels", () => {
  assert.equal(getInboxKindBadge({ kind: "text" }), "文本");
  assert.equal(getInboxKindBadge({ kind: "link", platform: "bilibili" }), "B站");
  assert.equal(getInboxKindBadge({ kind: "link", platform: "web" }), "网页链接");
  assert.equal(getInboxKindBadge({ kind: "image" }), "图片");
  assert.equal(getInboxKindBadge({ kind: "video" }), "视频");
  assert.equal(getInboxKindBadge({ kind: "file" }), "文件");

  assert.equal(getInboxFileBadge({ filename: "report.pdf", mimeType: "application/pdf" }), "PDF");
  assert.equal(getInboxFileBadge({ filename: "archive.zip", mimeType: "application/zip" }), "ZIP");
  assert.equal(getInboxFileBadge({ filename: "", mimeType: "video/mp4" }), "MP4");
  assert.equal(getInboxFileBadge({ filename: "", mimeType: "application/octet-stream" }), "");
});

test("resolveApiPath resolves safe relative API paths and safe HTTP URLs", () => {
  assert.equal(
    resolveApiPath("/api/items/1/download?dt=abc", "https://drop.example.com/"),
    "https://drop.example.com/api/items/1/download?dt=abc",
  );
  assert.equal(resolveApiPath("/api/items/1/download?dt=abc"), "/api/items/1/download?dt=abc");
  assert.equal(resolveApiPath("javascript:alert(1)"), "");
});

test("fetchInboxQueue, requestDownloadTicket, and ackInboxItem call exact endpoints with Bearer token", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/api/queue?direction=pc_to_phone")) {
      return new Response(
        JSON.stringify({ items: [{ id: "it-1", kind: "text", textContent: "hi" }], usedBytes: 10 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/items/it-2/download-ticket")) {
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: "999.sig",
          downloadPath: "/api/items/it-2/download?dt=999.sig",
          inlinePath: "/api/items/it-2/download?dt=999.sig&inline=1",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/items/it-2/ack")) {
      return new Response(
        JSON.stringify({ ok: true, item: { id: "it-2", status: "synced" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };

  const q = await fetchInboxQueue({ token: "secret-tok", fetchImpl: fakeFetch });
  assert.equal(q.items.length, 1);
  assert.equal(calls[0].url, "/api/queue?direction=pc_to_phone");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-tok");

  const ticket = await requestDownloadTicket("it-2", { token: "secret-tok", fetchImpl: fakeFetch });
  assert.equal(ticket.downloadPath, "/api/items/it-2/download?dt=999.sig");
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.headers.Authorization, "Bearer secret-tok");

  const ack = await ackInboxItem("it-2", { token: "secret-tok", fetchImpl: fakeFetch });
  assert.equal(ack.ok, true);
  assert.equal(calls[2].init.method, "POST");
  assert.equal(calls[2].init.headers.Authorization, "Bearer secret-tok");
});
