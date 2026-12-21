export const LIMITS = Object.freeze({
  MAX_VIDEO_BYTES: 262144000, // 250 MiB (250 * 1024 * 1024)
  MAX_DIRECT_BYTES: 15728640, // 15 MiB (15 * 1024 * 1024)
  CHUNK_SIZE: 8388608, // 8 MiB (8 * 1024 * 1024)
  MAX_COVER_BYTES: 5242880, // 5 MiB (5 * 1024 * 1024)
});

export const PLATFORM_LABELS = Object.freeze({
  douyin: "抖音",
  wechat_channel: "微信视频号",
  wechat_article: "公众号",
  bilibili: "B站",
  xiaohongshu: "小红书",
  kuaishou: "快手",
  web: "网页链接",
});

const URL_CANDIDATE_RE =
  /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/i;

const TRAILING_NOISE_CHARS = new Set([
  ",",
  ".",
  "!",
  "?",
  ";",
  ":",
  "'",
  '"',
  "]",
  "}",
  ">",
  "，",
  "。",
  "！",
  "？",
  "；",
  "：",
  "、",
  "）",
  "】",
  "》",
  "」",
  "』",
  "”",
  "’",
]);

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

function createAbortError(message = "上传已取消") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortError(err) {
  return Boolean(err && err.name === "AbortError");
}

function sleepWithSignal(ms, signal) {
  if (!ms || ms <= 0) {
    return signal?.aborted ? Promise.reject(createAbortError()) : Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(createAbortError());
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function matchesHost(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function stripTrailingPunctuation(rawUrl) {
  let cleaned = rawUrl;
  while (cleaned.length > 0) {
    const lastChar = cleaned[cleaned.length - 1];
    if (lastChar === ")") {
      const openCount = (cleaned.match(/\(/g) || []).length;
      const closeCount = (cleaned.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        cleaned = cleaned.slice(0, -1);
        continue;
      }
      break;
    }
    if (TRAILING_NOISE_CHARS.has(lastChar)) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    break;
  }
  return cleaned;
}

/**
 * Formats byte counts into compact binary MB / KB labels consistent with quota display.
 *
 * @param {number} bytes
 * @param {{ compact?: boolean }} [options]
 * @returns {string}
 */
export function formatBytes(bytes, options = {}) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) {
    return `${value} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(options.compact ? 0 : 1)} KB`;
  }
  const mb = value / (1024 * 1024);
  if (options.compact) {
    return mb >= 10 || Number.isInteger(mb)
      ? `${Math.round(mb)} MB`
      : `${mb.toFixed(1)} MB`;
  }
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

/**
 * Infers `'video'`, `'image'`, or `'file'` from MIME type or filename extension.
 *
 * @param {{ type?: string, name?: string }} file
 * @returns {'video'|'image'|'file'}
 */
export function inferMediaKind(file) {
  const mime = String(file?.type || "").trim().toLowerCase();
  const name = String(file?.name || "").trim();
  if (mime.startsWith("video/")) {
    return "video";
  }
  if (mime.startsWith("image/")) {
    return "image";
  }
  if (/\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(name)) {
    return "video";
  }
  if (/\.(jpg|jpeg|png|gif|webp|bmp|heic|heif|avif)$/i.test(name)) {
    return "image";
  }
  return "file";
}

/**
 * Extracts clean URL and domestic platform metadata from share copy text.
 *
 * @param {string} rawText
 * @returns {{ kind: 'link'|'text', url: string, platform: string, platformLabel: string }}
 */
export function detectShareInfo(rawText) {
  const normalized =
    typeof rawText === "string" ? rawText.replace(/\r\n/g, "\n").trim() : "";
  if (!normalized) {
    return { kind: "text", url: "", platform: "", platformLabel: "" };
  }

  const match = normalized.match(URL_CANDIDATE_RE);
  if (!match) {
    return { kind: "text", url: "", platform: "", platformLabel: "" };
  }

  const candidate = stripTrailingPunctuation(match[0]);
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { kind: "text", url: "", platform: "", platformLabel: "" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "text", url: "", platform: "", platformLabel: "" };
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  let platform = "web";
  if (matchesHost(host, "douyin.com") || matchesHost(host, "iesdouyin.com")) {
    platform = "douyin";
  } else if (
    matchesHost(host, "channels.weixin.qq.com") ||
    (matchesHost(host, "weixin.qq.com") && path.startsWith("/sph/"))
  ) {
    platform = "wechat_channel";
  } else if (matchesHost(host, "mp.weixin.qq.com")) {
    platform = "wechat_article";
  } else if (
    matchesHost(host, "b23.tv") ||
    matchesHost(host, "bilibili.com") ||
    matchesHost(host, "bili2233.cn")
  ) {
    platform = "bilibili";
  } else if (
    matchesHost(host, "xhslink.com") ||
    matchesHost(host, "xiaohongshu.com")
  ) {
    platform = "xiaohongshu";
  } else if (
    matchesHost(host, "kuaishou.com") ||
    matchesHost(host, "chenzhongtech.com") ||
    matchesHost(host, "kwai.com")
  ) {
    platform = "kuaishou";
  }

  return {
    kind: "link",
    url: candidate,
    platform,
    platformLabel: PLATFORM_LABELS[platform] || "网页链接",
  };
}

/**
 * Computes lowercase hex SHA-256 digest of an ArrayBuffer / BufferSource via Web Crypto.
 *
 * @param {ArrayBuffer | ArrayBufferView} arrayBuffer
 * @returns {Promise<string>}
 */
export async function computeBufferSha256Hex(arrayBuffer) {
  if (!arrayBuffer) {
    throw new TypeError("arrayBuffer is required");
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    throw new Error("当前环境不支持 Web Crypto SHA-256 校验");
  }

  const digest = await subtle.digest("SHA-256", arrayBuffer);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function buildHttpError(response, fallbackMessage) {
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
  if (response.status === 507) {
    message = serverMessage || "云端空间已满，请先打开电脑同步清理";
  } else if (response.status === 401 || response.status === 403) {
    message = "访问令牌无效或未填写，请在右上角设置中核对 DROP_API_TOKEN";
  } else if (response.status === 503) {
    message = "云端服务尚未配置 DROP_API_TOKEN";
  } else if (response.status === 413 && !serverMessage) {
    message = "文件体积超出云端允许上限";
  }

  const err = new Error(message);
  err.status = response.status;
  err.serverError = serverMessage;
  return err;
}

function isRetryableStatus(status) {
  return (
    status === 408 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 504
  );
}

async function executeWithRetry(fn, { maxRetries = 3, retryDelayMs = 300, signal } = {}) {
  const retries = Math.max(0, Number(maxRetries) || 0);
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (isAbortError(err)) {
        throw err;
      }
      const status = typeof err?.status === "number" ? err.status : null;
      const retryable = status === null ? true : isRetryableStatus(status);
      if (!retryable || attempt >= retries) {
        throw err;
      }
      const delay = retryDelayMs > 0 ? retryDelayMs * 2 ** attempt : 0;
      await sleepWithSignal(delay, signal);
    }
  }

  throw lastError;
}

/**
 * Uploads a media file using sequential 8 MiB `file.slice()` reads, per-chunk SHA-256
 * verification, automatic retries with exponential backoff, and resume metadata on error.
 * Never calls `file.arrayBuffer()` on the full file.
 *
 * @param {Blob | File} file
 * @param {{
 *   apiBase?: string,
 *   token?: string,
 *   kind?: 'video'|'image',
 *   title?: string,
 *   chunkSize?: number,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   fetchImpl?: typeof fetch,
 *   onProgress?: (progress: {
 *     phase: 'init'|'uploading'|'completing'|'complete',
 *     itemId: string,
 *     chunkIndex: number,
 *     totalChunks: number,
 *     uploadedBytes: number,
 *     totalBytes: number,
 *     percent: number,
 *   }) => void,
 *   signal?: AbortSignal,
 *   resumeState?: {
 *     itemId: string,
 *     chunkSize: number,
 *     totalChunks: number,
 *     uploadedIndices: number[],
 *     item?: object,
 *   },
 * }} [options]
 * @returns {Promise<{ item: object, uploadedChunks: Array<{ index: number, byteLength: number, sha256: string }> }>}
 */
export async function uploadFileInChunks(file, options = {}) {
  if (!file || typeof file.size !== "number" || typeof file.slice !== "function") {
    throw new TypeError("无效的文件对象，缺少 size 或 slice()");
  }
  if (file.size <= 0) {
    throw new Error("文件为空，无法上传");
  }
  if (file.size > LIMITS.MAX_VIDEO_BYTES) {
    throw new Error(
      `文件超过 250 MB 上限（当前 ${formatBytes(file.size)}），已拦截发送`,
    );
  }

  const {
    apiBase = "",
    token = "",
    kind,
    title,
    chunkSize = LIMITS.CHUNK_SIZE,
    maxRetries = 3,
    retryDelayMs = 300,
    fetchImpl = globalThis.fetch,
    onProgress,
    signal,
    resumeState,
  } = options;

  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  const base = normalizeApiBase(apiBase);
  const requestedChunkSize = Math.max(
    1,
    Math.min(Number(chunkSize) || LIMITS.CHUNK_SIZE, LIMITS.CHUNK_SIZE),
  );
  const resolvedKind =
    kind === "video" || kind === "image" || kind === "file"
      ? kind
      : inferMediaKind(file);
  const filename =
    typeof file.name === "string" && file.name.trim()
      ? file.name.trim()
      : resolvedKind === "video"
        ? "video.mp4"
        : resolvedKind === "image"
          ? "image.bin"
          : "upload.bin";
  const mimeType =
    typeof file.type === "string" && file.type.trim()
      ? file.type.trim()
      : "application/octet-stream";

  let itemId;
  let effectiveChunkSize;
  let totalChunks;
  let initItem = null;
  const uploadedSet = new Set();
  const uploadedChunks = [];

  if (resumeState && resumeState.itemId) {
    itemId = resumeState.itemId;
    effectiveChunkSize = Math.max(
      1,
      Math.min(Number(resumeState.chunkSize) || requestedChunkSize, LIMITS.CHUNK_SIZE),
    );
    totalChunks =
      Number(resumeState.totalChunks) > 0
        ? Number(resumeState.totalChunks)
        : Math.ceil(file.size / effectiveChunkSize);
    initItem = resumeState.item || null;
    for (const idx of resumeState.uploadedIndices || []) {
      uploadedSet.add(idx);
    }
  } else {
    const initPayload = {
      mode: "chunked",
      kind: resolvedKind,
      filename,
      mimeType,
      totalBytes: file.size,
      chunkSize: requestedChunkSize,
    };
    if (typeof title === "string" && title.trim()) {
      initPayload.title = title.trim();
    }

    const initRes = await fetchImpl(`${base}/api/items`, {
      method: "POST",
      headers: buildAuthHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify(initPayload),
      signal,
    });
    if (!initRes.ok) {
      throw await buildHttpError(initRes, "初始化分片上传失败");
    }
    const initJson = await initRes.json();
    initItem = initJson.item;
    itemId = initItem?.id;
    if (!itemId) {
      throw new Error("服务端未返回有效的上传条目 ID");
    }
    effectiveChunkSize =
      Number(initJson.chunkSize) > 0
        ? Math.min(Number(initJson.chunkSize), LIMITS.CHUNK_SIZE)
        : requestedChunkSize;
    totalChunks =
      Number(initJson.totalChunks) > 0
        ? Number(initJson.totalChunks)
        : Math.ceil(file.size / effectiveChunkSize);
  }

  let uploadedBytes = 0;
  for (const idx of uploadedSet) {
    const start = idx * effectiveChunkSize;
    const end = Math.min(start + effectiveChunkSize, file.size);
    if (end > start) {
      uploadedBytes += end - start;
      uploadedChunks.push({ index: idx, byteLength: end - start, sha256: "" });
    }
  }

  const emitProgress = (phase, chunkIndex, percentOverride) => {
    if (typeof onProgress !== "function") {
      return;
    }
    const percent =
      typeof percentOverride === "number"
        ? percentOverride
        : Math.min(99, Math.round((uploadedBytes / file.size) * 100));
    onProgress({
      phase,
      itemId,
      chunkIndex,
      totalChunks,
      uploadedBytes,
      totalBytes: file.size,
      percent,
    });
  };

  const attachResume = (err) => {
    if (err && typeof err === "object") {
      err.resumeState = {
        itemId,
        chunkSize: effectiveChunkSize,
        totalChunks,
        uploadedIndices: Array.from(uploadedSet).sort((a, b) => a - b),
        item: initItem,
      };
    }
    return err;
  };

  emitProgress("init", 0, Math.round((uploadedBytes / file.size) * 100));

  for (let index = 0; index < totalChunks; index += 1) {
    if (uploadedSet.has(index)) {
      continue;
    }
    if (signal?.aborted) {
      throw attachResume(createAbortError());
    }

    const start = index * effectiveChunkSize;
    const end = Math.min(start + effectiveChunkSize, file.size);
    const sliceBlob = file.slice(start, end);
    let chunkBuffer = await sliceBlob.arrayBuffer();
    const byteLength = chunkBuffer.byteLength;
    const sha256 = await computeBufferSha256Hex(chunkBuffer);

    emitProgress("uploading", index);

    try {
      await executeWithRetry(
        async () => {
          const putRes = await fetchImpl(
            `${base}/api/items/${encodeURIComponent(itemId)}/chunks/${index}`,
            {
              method: "PUT",
              headers: buildAuthHeaders(token, {
                "Content-Type": "application/octet-stream",
                "X-Chunk-Sha256": sha256,
              }),
              body: chunkBuffer,
              signal,
            },
          );
          if (!putRes.ok) {
            throw await buildHttpError(
              putRes,
              `分片 ${index + 1}/${totalChunks} 上传失败`,
            );
          }
        },
        { maxRetries, retryDelayMs, signal },
      );
    } catch (err) {
      chunkBuffer = null;
      throw attachResume(err);
    }

    chunkBuffer = null; // Release slice memory promptly on iOS Safari
    uploadedSet.add(index);
    uploadedBytes += byteLength;
    uploadedChunks.push({ index, byteLength, sha256 });
    emitProgress("uploading", index);
  }

  emitProgress("completing", Math.max(0, totalChunks - 1), 99);

  let completedItem;
  try {
    completedItem = await executeWithRetry(
      async () => {
        const completeRes = await fetchImpl(
          `${base}/api/items/${encodeURIComponent(itemId)}/complete`,
          {
            method: "POST",
            headers: buildAuthHeaders(token),
            signal,
          },
        );
        if (!completeRes.ok) {
          throw await buildHttpError(completeRes, "完成分片合并校验失败");
        }
        const json = await completeRes.json();
        return json.item;
      },
      { maxRetries, retryDelayMs, signal },
    );
  } catch (err) {
    throw attachResume(err);
  }

  emitProgress("complete", Math.max(0, totalChunks - 1), 100);
  uploadedChunks.sort((a, b) => a.index - b.index);
  return { item: completedItem, uploadedChunks };
}

/**
 * Sends a text/link item, link + <=5 MiB cover screenshot, or <=15 MiB direct file.
 *
 * @param {{
 *   text?: string,
 *   file?: Blob | File | null,
 *   cover?: Blob | File | null,
 *   title?: string,
 *   apiBase?: string,
 *   token?: string,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 * }} params
 * @returns {Promise<{ item: object }>}
 */
export async function uploadDirectItem({
  text = "",
  file = null,
  cover = null,
  title = "",
  apiBase = "",
  token = "",
  fetchImpl = globalThis.fetch,
  signal,
}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const trimmedText = typeof text === "string" ? text.trim() : "";

  if (cover && typeof cover.size === "number") {
    if (cover.size <= 0) {
      throw new Error("封面截图为空，无法发送");
    }
    if (cover.size > LIMITS.MAX_COVER_BYTES) {
      throw new Error(
        `封面截图超过 5 MB 上限（当前 ${formatBytes(cover.size)}）`,
      );
    }
  }

  if (file && typeof file.size === "number") {
    if (file.size <= 0) {
      throw new Error("所选文件为空，无法发送");
    }
    if (file.size > LIMITS.MAX_DIRECT_BYTES) {
      throw new Error(
        `文件超过 15 MiB 直传上限（当前 ${formatBytes(file.size)}），请走分片上传`,
      );
    }
  }

  if (!trimmedText && !file) {
    throw new Error("请输入链接/文本，或选择照片/视频");
  }

  const base = normalizeApiBase(apiBase);

  if (!file && !cover) {
    const payload = { text: trimmedText };
    if (typeof title === "string" && title.trim()) {
      payload.title = title.trim();
    }
    const res = await fetchImpl(`${base}/api/items`, {
      method: "POST",
      headers: buildAuthHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      throw await buildHttpError(res, "发送文本/链接失败");
    }
    return await res.json();
  }

  const form = new FormData();
  if (trimmedText) {
    form.append("text", trimmedText);
  }
  if (typeof title === "string" && title.trim()) {
    form.append("title", title.trim());
  }
  if (cover) {
    form.append("cover", cover, cover.name || "cover.jpg");
  }
  if (file) {
    form.append("kind", inferMediaKind(file));
    form.append("file", file, file.name || "upload.bin");
  }

  const res = await fetchImpl(`${base}/api/items`, {
    method: "POST",
    headers: buildAuthHeaders(token),
    body: form,
    signal,
  });
  if (!res.ok) {
    throw await buildHttpError(res, "上传失败");
  }
  return await res.json();
}

/**
 * Checks service auth & cloud storage quota via `GET /api/health`.
 *
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function fetchHealth({
  apiBase = "",
  token = "",
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(`${base}/api/health`, {
    method: "GET",
    headers: buildAuthHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!res.ok) {
    throw await buildHttpError(res, "无法连接云端服务");
  }
  return await res.json();
}

/**
 * Fetches recent sent items and quota usage via `GET /api/recent`.
 *
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function fetchRecent({
  apiBase = "",
  token = "",
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(`${base}/api/recent`, {
    method: "GET",
    headers: buildAuthHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!res.ok) {
    throw await buildHttpError(res, "加载最近发送列表失败");
  }
  return await res.json();
}

/**
 * Deletes/cancels a pending or uploading item via `DELETE /api/items/:id`.
 *
 * @param {string} id
 * @param {{ apiBase?: string, token?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function deleteItem(
  id,
  { apiBase = "", token = "", fetchImpl = globalThis.fetch, signal } = {},
) {
  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(
    `${base}/api/items/${encodeURIComponent(String(id))}`,
    {
      method: "DELETE",
      headers: buildAuthHeaders(token),
      signal,
    },
  );
  if (!res.ok) {
    throw await buildHttpError(res, "撤回条目失败");
  }
  return await res.json();
}

/**
 * Claims a one-time 90s pairing code via `POST /api/pair/claim` (no Bearer token required).
 *
 * @param {{ code: string, apiBase?: string, fetchImpl?: typeof fetch, signal?: AbortSignal }} params
 */
export async function claimPairCode({
  code,
  apiBase = "",
  fetchImpl = globalThis.fetch,
  signal,
}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  const cleanCode = String(code || "").trim();
  if (!cleanCode) {
    throw new Error("配对码无效或已过期，请在电脑端重新点击扫码连接");
  }

  const base = normalizeApiBase(apiBase);
  const res = await fetchImpl(`${base}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: cleanCode }),
    cache: "no-store",
    signal,
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok || !data?.token) {
    const err = new Error(
      data?.error ||
        (res.status === 503
          ? "云端服务尚未配置 DROP_API_TOKEN"
          : "配对码无效或已过期，请在电脑端重新点击扫码连接"),
    );
    err.status = res.status;
    throw err;
  }

  return data;
}
