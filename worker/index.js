import { createHash, randomBytes, randomUUID } from "node:crypto";

import { requireAuth, safeTokenEquals } from "./auth.js";
import {
  claimPairCode,
  cleanupExpired,
  createDirectFileItem,
  createItem,
  createPairCode,
  deleteItemRecords,
  getItemById,
  getQueueStats,
  getReceivedChunkSummary,
  listPendingQueue,
  listRecentItems,
  markItemPending,
  markItemSynced,
  upsertChunkRecord,
} from "./db.js";
import { parseShareText } from "./parser.js";
import { createKvChunkStorage } from "./storage.js";

export const LIMITS = {
  MAX_VIDEO_BYTES: 262144000,
  MAX_DIRECT_BYTES: 15728640,
  CHUNK_SIZE: 8388608,
  MAX_CHUNKS: 40,
  QUOTA_BYTES: 891289600,
  PENDING_TTL_MS: 259200000,
  SYNCED_TTL_MS: 86400000,
};

const MAX_COVER_BYTES = 5 * 1024 * 1024;
const QUOTA_EXCEEDED_MSG = "云端暂存空间已满，请先打开电脑同步清理";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const PAIR_CODE_RE = /^[a-f0-9]{32,64}$/;
const PAIR_TTL_MS = 90_000;
const INVALID_PAIR_CODE_MSG = "配对码无效或已过期，请在电脑端重新点击扫码连接";

const CHUNK_ROUTE_RE = /^\/api\/items\/([^/]+)\/chunks\/([^/]+)$/;
const COMPLETE_ROUTE_RE = /^\/api\/items\/([^/]+)\/complete$/;
const COVER_ROUTE_RE = /^\/api\/items\/([^/]+)\/cover$/;
const ACK_ROUTE_RE = /^\/api\/items\/([^/]+)\/ack$/;
const ITEM_ROUTE_RE = /^\/api\/items\/([^/]+)$/;
const TICKET_ROUTE_RE = /^\/api\/items\/([^/]+)\/download-ticket$/;
const DOWNLOAD_ROUTE_RE = /^\/api\/items\/([^/]+)\/download$/;

const DIRECTIONS = ["phone_to_pc", "pc_to_phone"];
const DEFAULT_DIRECTION = "phone_to_pc";
const TICKET_TTL_MS = 60_000;
const INLINE_SAFE_MIME_RE =
  /^(image\/(png|jpeg|gif|webp|heic|heif)|video\/[^\s;]+|audio\/[^\s;]+|application\/pdf)$/;
const UNSAFE_MIME_RE =
  /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|[^\s;]+\+xml|text\/javascript|application\/javascript|application\/x-javascript|text\/ecmascript|application\/ecmascript)$/;

/** Returns the direction string, the default when omitted, or null when invalid. */
function normalizeDirection(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_DIRECTION;
  }
  if (typeof raw === "string" && DIRECTIONS.includes(raw.trim())) {
    return raw.trim();
  }
  return null;
}

const INVALID_DIRECTION_RESPONSE = () =>
  jsonResponse(
    { error: "direction must be 'phone_to_pc' or 'pc_to_phone'" },
    400,
  );

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return Array.from(new Uint8Array(sig), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function verifyTicket(ticket, itemId, secret, now) {
  if (typeof ticket !== "string") {
    return false;
  }
  const match = ticket.match(/^(\d{1,16})\.([a-f0-9]{64})$/);
  if (!match) {
    return false;
  }
  const exp = Number(match[1]);
  const expected = await hmacHex(secret, `${itemId}.${exp}`);
  const equal = await safeTokenEquals(match[2], expected);
  return equal && exp > now;
}

function contentDisposition(filename, inline) {
  const name = (filename || "download.bin").replace(/[\r\n]/g, " ");
  const ascii = name.replace(/[^\x20-\x7e]|["\\;]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function handleDownloadTicket(db, env, itemId, now) {
  const item = await getItemById(db, itemId);
  if (!item) {
    return jsonResponse({ error: "Item not found" }, 404);
  }
  if (item.status !== "pending" || item.totalChunks <= 0) {
    return jsonResponse({ error: "Item is not downloadable" }, 409);
  }
  const exp = now + TICKET_TTL_MS;
  const sig = await hmacHex(env.DROP_API_TOKEN.trim(), `${itemId}.${exp}`);
  const ticket = `${exp}.${sig}`;
  const base = `/api/items/${encodeURIComponent(itemId)}/download?dt=${ticket}`;
  return jsonResponse({
    ok: true,
    ticket,
    expiresAt: exp,
    downloadPath: base,
    inlinePath: `${base}&inline=1`,
  });
}

async function handleDownload(db, storage, itemId, wantInline) {
  const item = await getItemById(db, itemId);
  if (!item || item.status !== "pending" || item.totalChunks <= 0) {
    return jsonResponse({ error: "Item not found" }, 404);
  }

  const rawMime = (item.mimeType || "").split(";")[0].trim().toLowerCase();
  const contentType =
    !rawMime || UNSAFE_MIME_RE.test(rawMime)
      ? "application/octet-stream"
      : rawMime;
  const inline = wantInline && INLINE_SAFE_MIME_RE.test(contentType);

  let index = 0;
  const total = item.totalChunks;
  const stream = new ReadableStream({
    async pull(controller) {
      if (index >= total) {
        controller.close();
        return;
      }
      const bytes = await storage.getChunk(itemId, index);
      if (!bytes) {
        controller.error(new Error(`Chunk ${index} missing`));
        return;
      }
      index += 1;
      controller.enqueue(new Uint8Array(bytes));
      if (index >= total) {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-length": String(item.totalBytes),
      "content-type": contentType,
      "content-disposition": contentDisposition(
        item.filename || item.title,
        inline,
      ),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: JSON_HEADERS,
  });
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseNonNegativeInt(raw) {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function isBlobLike(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.arrayBuffer === "function" &&
    typeof value.size === "number"
  );
}

function combineShareInput(text, rawText, url) {
  const primary =
    typeof text === "string"
      ? text.trim()
      : typeof rawText === "string"
        ? rawText.trim()
        : "";
  const urlPart = typeof url === "string" ? url.trim() : "";

  if (!primary) {
    return urlPart;
  }
  if (urlPart && !primary.includes(urlPart)) {
    return `${primary}\n${urlPart}`;
  }
  return primary;
}

function inferMediaKind(mimeType, filename, forceFile = false) {
  if (forceFile) {
    return "file";
  }
  if (mimeType.startsWith("video/")) {
    return "video";
  }
  if (mimeType.startsWith("image/")) {
    return "image";
  }
  if (/\.(mp4|mov|m4v|webm|mkv)$/i.test(filename)) {
    return "video";
  }
  return "image";
}

async function handleMultipartCreate(request, db, storage, now) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse({ error: "Invalid multipart form data" }, 400);
  }

  const rawInput = combineShareInput(
    form.get("text"),
    form.get("rawText"),
    form.get("url"),
  );
  const titleField = form.get("title");
  const direction = normalizeDirection(form.get("direction"));
  if (direction === null) {
    return INVALID_DIRECTION_RESPONSE();
  }
  const kindField = form.get("kind");
  const titleOverride = typeof titleField === "string" ? titleField.trim() : "";
  const fileEntry = form.get("file");
  const coverEntry = form.get("cover");

  const hasFile = isBlobLike(fileEntry);
  const hasCover = isBlobLike(coverEntry) && coverEntry.size > 0;
  const parsed = rawInput ? parseShareText(rawInput) : null;

  // Direct media upload when `file` is supplied and no platform/web link was provided
  if (hasFile && (!parsed || parsed.kind !== "link")) {
    if (fileEntry.size <= 0) {
      return jsonResponse({ error: "Uploaded file is empty" }, 400);
    }
    if (fileEntry.size > LIMITS.MAX_DIRECT_BYTES) {
      return jsonResponse(
        { error: "File exceeds 15 MiB direct upload limit" },
        413,
      );
    }

    const { usedBytes } = await getQueueStats(db);
    if (usedBytes + fileEntry.size > LIMITS.QUOTA_BYTES) {
      return jsonResponse({ error: QUOTA_EXCEEDED_MSG }, 507);
    }

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    if (bytes.byteLength <= 0) {
      return jsonResponse({ error: "Uploaded file is empty" }, 400);
    }
    if (bytes.byteLength > LIMITS.MAX_DIRECT_BYTES) {
      return jsonResponse(
        { error: "File exceeds 15 MiB direct upload limit" },
        413,
      );
    }

    const filename =
      typeof fileEntry.name === "string" && fileEntry.name.trim()
        ? fileEntry.name.trim()
        : "upload.bin";
    const mimeType =
      typeof fileEntry.type === "string" && fileEntry.type.trim()
        ? fileEntry.type.trim().toLowerCase()
        : "application/octet-stream";
    const kind = inferMediaKind(
      mimeType,
      filename,
      kindField === "file" ||
        (direction === "pc_to_phone" &&
          !mimeType.startsWith("image/") &&
          !mimeType.startsWith("video/")),
    );
    const id = randomUUID();
    const sha256 = sha256Hex(bytes);

    await storage.putChunk(id, 0, bytes);
    const item = await createDirectFileItem(
      db,
      {
        id,
        kind,
        status: "pending",
        platform: "",
        title: titleOverride || parsed?.title || filename,
        textContent: rawInput,
        url: "",
        filename,
        mimeType,
        totalBytes: bytes.byteLength,
        chunkSize: bytes.byteLength,
        totalChunks: 1,
        hasCoverChunk: false,
        coverMime: "",
        createdAt: now,
        syncedAt: null,
        expiresAt: now + LIMITS.PENDING_TTL_MS,
        direction,
      },
      {
        byteLength: bytes.byteLength,
        sha256,
        uploadedAt: now,
      },
    );
    return jsonResponse({ item }, 201);
  }

  if (!parsed) {
    return jsonResponse(
      { error: "Either text/url or a file attachment is required" },
      400,
    );
  }

  let coverBlob = null;
  if (hasCover) {
    coverBlob = coverEntry;
  } else if (hasFile && fileEntry.size > 0) {
    coverBlob = fileEntry;
  }

  let coverBytes = null;
  let coverMime = "";
  if (coverBlob) {
    coverMime =
      typeof coverBlob.type === "string" && coverBlob.type.trim()
        ? coverBlob.type.trim().toLowerCase()
        : "image/jpeg";
    if (
      coverMime !== "application/octet-stream" &&
      !coverMime.startsWith("image/")
    ) {
      return jsonResponse({ error: "Cover attachment must be an image" }, 400);
    }
    if (coverBlob.size > MAX_COVER_BYTES) {
      return jsonResponse({ error: "Cover image exceeds 5 MiB limit" }, 413);
    }
    const { usedBytes } = await getQueueStats(db);
    if (usedBytes + coverBlob.size > LIMITS.QUOTA_BYTES) {
      return jsonResponse({ error: QUOTA_EXCEEDED_MSG }, 507);
    }
    coverBytes = new Uint8Array(await coverBlob.arrayBuffer());
  }

  const id = randomUUID();
  if (coverBytes) {
    await storage.putCover(id, coverBytes, coverMime);
  }

  const item = await createItem(db, {
    id,
    kind: parsed.kind,
    status: "pending",
    platform: parsed.platform,
    title: titleOverride || parsed.title,
    textContent: parsed.textContent,
    url: parsed.url,
    filename: "",
    mimeType: "",
    totalBytes: coverBytes ? coverBytes.byteLength : 0,
    chunkSize: 0,
    totalChunks: 0,
    hasCoverChunk: Boolean(coverBytes),
    coverMime: coverBytes ? coverMime : "",
    createdAt: now,
    syncedAt: null,
    expiresAt: now + LIMITS.PENDING_TTL_MS,
    direction,
  });

  return jsonResponse({ item }, 201);
}

async function handleJsonCreate(request, db, now) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "JSON body must be an object" }, 400);
  }

  const direction = normalizeDirection(body.direction);
  if (direction === null) {
    return INVALID_DIRECTION_RESPONSE();
  }

  if (body.mode === "chunked") {
    const kind = body.kind;
    if (kind !== "video" && kind !== "image" && kind !== "file") {
      return jsonResponse(
        { error: "kind must be 'video', 'image' or 'file' for chunked uploads" },
        400,
      );
    }

    const totalBytes = body.totalBytes;
    if (!Number.isInteger(totalBytes) || totalBytes <= 0) {
      return jsonResponse(
        { error: "totalBytes must be a positive integer" },
        400,
      );
    }
    if (totalBytes > LIMITS.MAX_VIDEO_BYTES) {
      return jsonResponse(
        { error: "File exceeds 250 MB maximum upload limit" },
        413,
      );
    }

    let chunkSize = LIMITS.CHUNK_SIZE;
    if (body.chunkSize !== undefined && body.chunkSize !== null) {
      if (!Number.isInteger(body.chunkSize) || body.chunkSize < 1) {
        return jsonResponse(
          { error: "chunkSize must be a positive integer" },
          400,
        );
      }
      chunkSize = Math.min(body.chunkSize, LIMITS.CHUNK_SIZE);
    }

    const totalChunks = Math.ceil(totalBytes / chunkSize);
    if (totalChunks > LIMITS.MAX_CHUNKS) {
      return jsonResponse(
        {
          error: `Too many chunks (${totalChunks}); maximum is ${LIMITS.MAX_CHUNKS}`,
        },
        400,
      );
    }

    const { usedBytes } = await getQueueStats(db);
    if (usedBytes + totalBytes > LIMITS.QUOTA_BYTES) {
      return jsonResponse({ error: QUOTA_EXCEEDED_MSG }, 507);
    }

    const filename =
      typeof body.filename === "string" ? body.filename.trim() : "";
    const mimeType =
      typeof body.mimeType === "string" ? body.mimeType.trim() : "";
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : filename;

    const item = await createItem(db, {
      id: randomUUID(),
      kind,
      status: "uploading",
      platform: "",
      title,
      textContent: "",
      url: "",
      filename,
      mimeType,
      totalBytes,
      chunkSize,
      totalChunks,
      hasCoverChunk: false,
      coverMime: "",
      createdAt: now,
      syncedAt: null,
      expiresAt: now + LIMITS.PENDING_TTL_MS,
      direction,
    });

    return jsonResponse({ item, chunkSize, totalChunks }, 201);
  }

  const rawInput = combineShareInput(body.text, body.rawText, body.url);
  if (!rawInput) {
    return jsonResponse(
      { error: "text, rawText, or url is required" },
      400,
    );
  }

  const parsed = parseShareText(rawInput);
  const titleOverride = typeof body.title === "string" ? body.title.trim() : "";

  const item = await createItem(db, {
    id: randomUUID(),
    kind: parsed.kind,
    status: "pending",
    platform: parsed.platform,
    title: titleOverride || parsed.title,
    textContent: parsed.textContent,
    url: parsed.url,
    filename: "",
    mimeType: "",
    totalBytes: 0,
    chunkSize: 0,
    totalChunks: 0,
    hasCoverChunk: false,
    coverMime: "",
    createdAt: now,
    syncedAt: null,
    expiresAt: now + LIMITS.PENDING_TTL_MS,
    direction,
  });

  return jsonResponse({ item }, 201);
}

async function handlePutChunk(request, db, storage, itemId, index, now) {
  const item = await getItemById(db, itemId);
  if (!item) {
    return jsonResponse({ error: "Item not found" }, 404);
  }
  if (item.status !== "uploading") {
    return jsonResponse({ error: "Item is not in uploading state" }, 409);
  }
  if (index < 0 || index >= item.totalChunks) {
    return jsonResponse({ error: "Chunk index out of range" }, 400);
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > LIMITS.CHUNK_SIZE) {
      return jsonResponse({ error: "Chunk exceeds 8 MiB limit" }, 413);
    }
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength <= 0) {
    return jsonResponse({ error: "Chunk body cannot be empty" }, 400);
  }
  if (bytes.byteLength > LIMITS.CHUNK_SIZE) {
    return jsonResponse({ error: "Chunk exceeds 8 MiB limit" }, 413);
  }

  const sha256 = sha256Hex(bytes);
  const expectedSha = request.headers.get("x-chunk-sha256");
  if (
    expectedSha !== null &&
    expectedSha.trim().length > 0 &&
    expectedSha.trim().toLowerCase() !== sha256
  ) {
    return jsonResponse(
      {
        error: "Chunk SHA-256 mismatch",
        expected: expectedSha.trim().toLowerCase(),
        actual: sha256,
      },
      422,
    );
  }

  await storage.putChunk(itemId, index, bytes);
  await upsertChunkRecord(db, {
    itemId,
    index,
    byteLength: bytes.byteLength,
    sha256,
    uploadedAt: now,
  });

  return jsonResponse({
    ok: true,
    itemId,
    index,
    byteLength: bytes.byteLength,
    sha256,
  });
}

async function handleCompleteItem(db, itemId) {
  const item = await getItemById(db, itemId);
  if (!item) {
    return jsonResponse({ error: "Item not found" }, 404);
  }
  if (item.status === "pending") {
    return jsonResponse({ item });
  }
  if (item.status !== "uploading") {
    return jsonResponse(
      { error: "Item cannot be completed from current status" },
      409,
    );
  }

  const summary = await getReceivedChunkSummary(db, itemId);
  if (
    summary.chunkCount !== item.totalChunks ||
    summary.receivedBytes !== item.totalBytes
  ) {
    return jsonResponse(
      {
        error: "Uploaded chunks incomplete or total bytes mismatch",
        expectedChunks: item.totalChunks,
        receivedChunks: summary.chunkCount,
        expectedBytes: item.totalBytes,
        receivedBytes: summary.receivedBytes,
      },
      400,
    );
  }

  const updated = await markItemPending(db, itemId);
  return jsonResponse({ item: updated });
}

/**
 * Creates the Desktop Drop Worker request handler with optional time injection for tests.
 *
 * @param {{ now?: () => number }} [options]
 */
export function createWorkerHandler(options = {}) {
  const getNow = typeof options.now === "function" ? options.now : () => Date.now();

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const { pathname } = url;

      if (!pathname.startsWith("/api/")) {
        if (env?.ASSETS && typeof env.ASSETS.fetch === "function") {
          return env.ASSETS.fetch(request);
        }
        return new Response("Not Found", { status: 404 });
      }

      const now = getNow();
      const method = request.method.toUpperCase();
      const db = env?.DROP_DB;

      // POST /api/pair/claim is the ONLY /api/* route exempt from Bearer auth
      if (pathname === "/api/pair/claim" && method === "POST") {
        const expectedToken =
          typeof env?.DROP_API_TOKEN === "string"
            ? env.DROP_API_TOKEN.trim()
            : "";
        if (!expectedToken) {
          return jsonResponse(
            { error: "Server auth token is not configured" },
            503,
          );
        }
        if (!db) {
          return jsonResponse(
            { error: "Server storage bindings are not configured" },
            500,
          );
        }

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }

        const code =
          body &&
          typeof body === "object" &&
          !Array.isArray(body) &&
          typeof body.code === "string"
            ? body.code.trim()
            : "";
        if (!PAIR_CODE_RE.test(code)) {
          return jsonResponse({ error: INVALID_PAIR_CODE_MSG }, 400);
        }

        const claimed = await claimPairCode(db, { code, now });
        if (!claimed) {
          return jsonResponse({ error: INVALID_PAIR_CODE_MSG }, 401);
        }

        return jsonResponse({ ok: true, token: expectedToken }, 200);
      }

      const downloadMatch = pathname.match(DOWNLOAD_ROUTE_RE);
      if (downloadMatch && method === "GET") {
        const itemId = decodeURIComponent(downloadMatch[1]);
        const secret =
          typeof env?.DROP_API_TOKEN === "string" ? env.DROP_API_TOKEN.trim() : "";
        if (!secret) {
          return jsonResponse(
            { error: "Server auth token is not configured" },
            503,
          );
        }
        let authorized = await verifyTicket(
          url.searchParams.get("dt"),
          itemId,
          secret,
          now,
        );
        if (!authorized) {
          authorized = (await requireAuth(request, secret)) === null;
        }
        if (!authorized) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        if (!db || !env?.DROP_KV) {
          return jsonResponse(
            { error: "Server storage bindings are not configured" },
            500,
          );
        }
        return handleDownload(
          db,
          createKvChunkStorage(env.DROP_KV),
          itemId,
          url.searchParams.get("inline") === "1",
        );
      }

      const authError = await requireAuth(request, env?.DROP_API_TOKEN);
      if (authError) {
        return new Response(await authError.text(), {
          status: authError.status,
          headers: JSON_HEADERS,
        });
      }

      const kv = env?.DROP_KV;
      if (!db || !kv) {
        return jsonResponse(
          { error: "Server storage bindings are not configured" },
          500,
        );
      }

      const storage = createKvChunkStorage(kv);

      if (pathname === "/api/pair/create" && method === "POST") {
        const code = randomBytes(24).toString("hex");
        await createPairCode(db, { code, now, ttlMs: PAIR_TTL_MS });
        return jsonResponse(
          {
            code,
            expiresAt: now + PAIR_TTL_MS,
            ttlSec: 90,
          },
          201,
        );
      }

      if (pathname === "/api/health" && method === "GET") {
        await cleanupExpired(db, now);
        const { pendingCount, usedBytes } = await getQueueStats(db);
        return jsonResponse({
          ok: true,
          pendingCount,
          usedBytes,
          quotaBytes: LIMITS.QUOTA_BYTES,
        });
      }

      if (pathname === "/api/items" && method === "POST") {
        await cleanupExpired(db, now);
        const contentType = (
          request.headers.get("content-type") || ""
        ).toLowerCase();
        if (contentType.includes("multipart/form-data")) {
          return handleMultipartCreate(request, db, storage, now);
        }
        return handleJsonCreate(request, db, now);
      }

      const chunkMatch = pathname.match(CHUNK_ROUTE_RE);
      if (chunkMatch) {
        const itemId = decodeURIComponent(chunkMatch[1]);
        const index = parseNonNegativeInt(decodeURIComponent(chunkMatch[2]));
        if (index === null) {
          return jsonResponse({ error: "Invalid chunk index" }, 400);
        }
        if (method === "PUT") {
          return handlePutChunk(request, db, storage, itemId, index, now);
        }
        if (method === "GET") {
          const bytes = await storage.getChunk(itemId, index);
          if (!bytes) {
            return jsonResponse({ error: "Chunk not found" }, 404);
          }
          return new Response(bytes, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(bytes.byteLength),
              "cache-control": "no-store",
            },
          });
        }
      }

      const ticketMatch = pathname.match(TICKET_ROUTE_RE);
      if (ticketMatch && method === "POST") {
        return handleDownloadTicket(
          db,
          env,
          decodeURIComponent(ticketMatch[1]),
          now,
        );
      }

      const completeMatch = pathname.match(COMPLETE_ROUTE_RE);
      if (completeMatch && method === "POST") {
        const itemId = decodeURIComponent(completeMatch[1]);
        return handleCompleteItem(db, itemId);
      }

      if (pathname === "/api/queue" && method === "GET") {
        await cleanupExpired(db, now);
        const queueDirection = normalizeDirection(
          url.searchParams.get("direction"),
        );
        if (queueDirection === null) {
          return INVALID_DIRECTION_RESPONSE();
        }
        const [items, stats] = await Promise.all([
          listPendingQueue(db, queueDirection),
          getQueueStats(db),
        ]);
        return jsonResponse({
          items,
          pendingCount: stats.pendingCount,
          usedBytes: stats.usedBytes,
          quotaBytes: LIMITS.QUOTA_BYTES,
        });
      }

      const coverMatch = pathname.match(COVER_ROUTE_RE);
      if (coverMatch && method === "GET") {
        const itemId = decodeURIComponent(coverMatch[1]);
        const cover = await storage.getCover(itemId);
        if (!cover) {
          return jsonResponse({ error: "Cover not found" }, 404);
        }
        return new Response(cover.bytes, {
          status: 200,
          headers: {
            "content-type": cover.contentType || "application/octet-stream",
            "content-length": String(cover.bytes.byteLength),
            "cache-control": "no-store",
          },
        });
      }

      const ackMatch = pathname.match(ACK_ROUTE_RE);
      if (ackMatch && method === "POST") {
        const itemId = decodeURIComponent(ackMatch[1]);
        const item = await getItemById(db, itemId);
        if (!item) {
          return jsonResponse({ error: "Item not found" }, 404);
        }
        await storage.deleteChunks(
          itemId,
          item.totalChunks,
          item.hasCoverChunk,
        );
        const syncedItem = await markItemSynced(
          db,
          itemId,
          now,
          LIMITS.SYNCED_TTL_MS,
        );
        return jsonResponse({ ok: true, item: syncedItem });
      }

      if (pathname === "/api/recent" && method === "GET") {
        await cleanupExpired(db, now);
        const rawRecent = url.searchParams.get("direction");
        const recentDirection =
          rawRecent === "all" ? "all" : normalizeDirection(rawRecent);
        if (recentDirection === null) {
          return INVALID_DIRECTION_RESPONSE();
        }
        const [items, stats] = await Promise.all([
          listRecentItems(db, 20, recentDirection),
          getQueueStats(db),
        ]);
        return jsonResponse({
          items,
          pendingCount: stats.pendingCount,
          usedBytes: stats.usedBytes,
          quotaBytes: LIMITS.QUOTA_BYTES,
        });
      }

      const itemMatch = pathname.match(ITEM_ROUTE_RE);
      if (itemMatch && method === "DELETE") {
        const itemId = decodeURIComponent(itemMatch[1]);
        const item = await getItemById(db, itemId);
        if (!item) {
          return jsonResponse({ error: "Item not found" }, 404);
        }
        if (item.status !== "synced") {
          await storage.deleteChunks(
            itemId,
            item.totalChunks,
            item.hasCoverChunk,
          );
        }
        await deleteItemRecords(db, itemId);
        return jsonResponse({ ok: true, id: itemId });
      }

      return jsonResponse({ error: "Not found" }, 404);
    },
  };
}

const defaultHandler = createWorkerHandler();

export default {
  fetch(request, env, ctx) {
    return defaultHandler.fetch(request, env, ctx);
  },
};
