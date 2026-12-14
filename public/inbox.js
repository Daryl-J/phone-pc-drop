import { PLATFORM_LABELS, formatBytes } from "./uploader.js";

export { formatBytes };

const SAFE_INLINE_IMAGE_MIME_RE =
  /^image\/(png|jpeg|jpg|gif|webp|heic|heif|avif|bmp)$/i;
const SAFE_INLINE_VIDEO_MIME_RE = /^video\/[^\s;]+$/i;
const UNSAFE_PREVIEW_EXT_RE = /\.(svg|svgz|html?|xhtml|xml|m?js)$/i;

function normalizeApiBase(apiBase = "") {
  return String(apiBase || "").trim().replace(/\/+$/, "");
}

function buildAuthHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (typeof token === "string" && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function buildInboxHttpError(response, fallbackMessage) {
  let serverMessage = "";
  try {
    const raw = await response.text();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === "string") {
        serverMessage = parsed.error;
      }
    }
  } catch {
    // Ignore non-JSON error bodies
  }

  let message = serverMessage || fallbackMessage || `请求失败 (${response.status})`;
  if (response.status === 401 || response.status === 403) {
    message = "访问令牌无效或未填写，请在右上角设置中核对 DROP_API_TOKEN";
  } else if (response.status === 404) {
    message = serverMessage || "该条目已清理或已过期";
  } else if (response.status === 503) {
    message = "云端服务尚未配置 DROP_API_TOKEN";
  }

  const err = new Error(message);
  err.status = response.status;
  err.serverError = serverMessage;
  return err;
}

/**
 * Strictly validates that a URL uses the `http:` or `https:` protocol.
 *
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Counts unread `pc_to_phone` items waiting in the phone inbox queue.
 *
 * @param {unknown} items
 * @returns {number}
 */
export function getUnreadCount(items) {
  if (!Array.isArray(items)) {
    return 0;
  }
  let count = 0;
  for (const item of items) {
    if (item && typeof item === "object" && item.status !== "synced") {
      count += 1;
    }
  }
  return count;
}

/**
 * Determines whether an inbox item supports safe lazy inline preview (`<img>` or `<video>`).
 * Mirrors Worker rules by rejecting SVG/HTML/XML and non-downloadable items.
 *
 * @param {unknown} item
 * @returns {boolean}
 */
export function canInlinePreview(item) {
  if (!item || typeof item !== "object") {
    return false;
  }
  if (item.kind !== "image" && item.kind !== "video") {
    return false;
  }
  if (typeof item.totalChunks === "number" && item.totalChunks <= 0) {
    return false;
  }

  const rawMime =
    typeof item.mimeType === "string"
      ? item.mimeType.split(";")[0].trim().toLowerCase()
      : "";
  const filename = typeof item.filename === "string" ? item.filename.trim() : "";

  if (rawMime) {
    if (item.kind === "image") {
      return SAFE_INLINE_IMAGE_MIME_RE.test(rawMime);
    }
    return SAFE_INLINE_VIDEO_MIME_RE.test(rawMime);
  }

  if (filename && UNSAFE_PREVIEW_EXT_RE.test(filename)) {
    return false;
  }
  return true;
}

/**
 * Returns a concise Chinese badge label for an inbox item's kind/platform.
 *
 * @param {Record<string, any>} item
 * @returns {string}
 */
export function getInboxKindBadge(item) {
  if (!item || typeof item !== "object") {
    return "条目";
  }
  if (item.kind === "link") {
    return PLATFORM_LABELS[item.platform] || "网页链接";
  }
  if (item.kind === "text") return "文本";
  if (item.kind === "image") return "图片";
  if (item.kind === "video") return "视频";
  if (item.kind === "file") return "文件";
  return "条目";
}

/**
 * Extracts a short uppercase format tag (e.g. `MP4`, `PDF`, `PNG`) for binary inbox items.
 *
 * @param {Record<string, any>} item
 * @returns {string}
 */
export function getInboxFileBadge(item) {
  if (!item || typeof item !== "object") {
    return "";
  }
  const filename = typeof item.filename === "string" ? item.filename.trim() : "";
  const extMatch = filename.match(/\.([a-z0-9]{1,8})$/i);
  if (extMatch) {
    return extMatch[1].toUpperCase();
  }
  const rawMime =
    typeof item.mimeType === "string"
      ? item.mimeType.split(";")[0].trim().toLowerCase()
      : "";
  if (rawMime && rawMime !== "application/octet-stream") {
    const slash = rawMime.indexOf("/");
    if (slash >= 0 && slash < rawMime.length - 1) {
      return rawMime
        .slice(slash + 1)
        .replace(/^x-/, "")
        .toUpperCase()
        .slice(0, 8);
    }
  }
  return "";
}

/**
 * Resolves a relative Worker path (such as `downloadPath` or `inlinePath`) against `apiBase`.
 *
 * @param {string} pathOrUrl
 * @param {string} [apiBase]
 * @returns {string}
 */
export function resolveApiPath(pathOrUrl, apiBase = "") {
  if (typeof pathOrUrl !== "string" || !pathOrUrl.trim()) {
    return "";
  }
  const trimmed = pathOrUrl.trim();
  if (trimmed.startsWith("/")) {
    return `${normalizeApiBase(apiBase)}${trimmed}`;
  }
  return isSafeHttpUrl(trimmed) ? trimmed : "";
}

/**
 * Fetches pending `pc_to_phone` items and quota statistics via `GET /api/queue?direction=pc_to_phone`.
 *
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function fetchInboxQueue({
  apiBase = "",
  token = "",
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(`${base}/api/queue?direction=pc_to_phone`, {
    method: "GET",
    headers: buildAuthHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!res.ok) {
    throw await buildInboxHttpError(res, "加载来自电脑收件箱失败");
  }
  return await res.json();
}

/**
 * Requests a fresh 60s HMAC download ticket via `POST /api/items/:id/download-ticket`.
 *
 * @param {string} id
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function requestDownloadTicket(
  id,
  { apiBase = "", token = "", fetchImpl = globalThis.fetch, signal } = {},
) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(
    `${base}/api/items/${encodeURIComponent(String(id))}/download-ticket`,
    {
      method: "POST",
      headers: buildAuthHeaders(token),
      cache: "no-store",
      signal,
    },
  );
  if (!res.ok) {
    throw await buildInboxHttpError(res, "获取下载凭证失败");
  }
  return await res.json();
}

/**
 * Marks a `pc_to_phone` item as received and clears its cloud KV chunks via `POST /api/items/:id/ack`.
 *
 * @param {string} id
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function ackInboxItem(
  id,
  { apiBase = "", token = "", fetchImpl = globalThis.fetch, signal } = {},
) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(
    `${base}/api/items/${encodeURIComponent(String(id))}/ack`,
    {
      method: "POST",
      headers: buildAuthHeaders(token),
      cache: "no-store",
      signal,
    },
  );
  if (!res.ok) {
    throw await buildInboxHttpError(res, "清理云端条目失败");
  }
  return await res.json();
}
