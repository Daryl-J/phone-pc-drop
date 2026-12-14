import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { detectDomesticPlatform } from "../worker/parser.js";
import { assertPathWithin, ensureDirs, sanitizeFilename } from "./files.js";
import { ensureImagePreview, extractVideoPosterAndMeta } from "./media.js";

const execFileAsync = promisify(execFile);

const MAX_CONCURRENCY = 2;
const DEFAULT_SCRAPE_TIMEOUT_SEC = 15;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const BV_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const CAPTCHA_RE =
  /(验证码|安全验证|环境异常|滑动验证|访问频次异常|请完成验证|captcha|verify\s*you\s*are\s*human)/i;

const NAMED_HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  middot: "\u00b7",
  copy: "\u00a9",
  reg: "\u00ae",
  times: "\u00d7",
  divide: "\u00f7",
  yen: "\u00a5",
};

function decodeHtmlEntities(input) {
  if (typeof input !== "string" || input.length === 0) {
    return "";
  }
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (full, body) => {
      if (body.startsWith("#x") || body.startsWith("#X")) {
        const code = Number.parseInt(body.slice(2), 16);
        if (
          Number.isInteger(code) &&
          code >= 0 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (body.startsWith("#")) {
        const code = Number.parseInt(body.slice(1), 10);
        if (
          Number.isInteger(code) &&
          code >= 0 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      const lower = body.toLowerCase();
      return Object.hasOwn(NAMED_HTML_ENTITIES, lower)
        ? NAMED_HTML_ENTITIES[lower]
        : full;
    },
  );
}

function normalizeInlineText(str) {
  return String(str || "")
    .replace(/[ \t\r\n]+/g, " ")
    .trim();
}

function parseTagAttributes(attrSource) {
  const attrs = {};
  const attrRe =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(attrSource)) !== null) {
    const key = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

function resolveHttpUrl(rawUrl, baseUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("//")) {
    try {
      const baseProto = baseUrl ? new URL(baseUrl).protocol : "https:";
      return new URL(`${baseProto}${trimmed}`).href;
    } catch {
      return `https:${trimmed}`;
    }
  }
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return "";
  } catch {
    return "";
  }
}

function parseFullHtmlMeta(html, baseUrl = "") {
  const text = typeof html === "string" ? html : "";
  const metaMap = new Map();

  const metaTagRe = /<meta\b([^>]*)>/gi;
  let metaMatch;
  while ((metaMatch = metaTagRe.exec(text)) !== null) {
    const attrs = parseTagAttributes(metaMatch[1]);
    const key = (attrs.property || attrs.name || attrs.itemprop || "")
      .trim()
      .toLowerCase();
    const content = attrs.content ?? "";
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const docTitle = titleMatch
    ? normalizeInlineText(decodeHtmlEntities(titleMatch[1]))
    : "";

  const msgCdnMatch = text.match(
    /(?:var|let|const)?\s*msg_cdn_url\s*=\s*(['"])([^'"\\]+)\1/i,
  );
  const msgCdnUrl = msgCdnMatch ? decodeHtmlEntities(msgCdnMatch[2]) : "";

  const rawTitle =
    metaMap.get("og:title") ||
    metaMap.get("twitter:title") ||
    docTitle ||
    "";
  const rawSummary =
    metaMap.get("og:description") ||
    metaMap.get("description") ||
    metaMap.get("twitter:description") ||
    "";
  const rawImage =
    metaMap.get("og:image") ||
    metaMap.get("msg_cdn_url") ||
    msgCdnUrl ||
    metaMap.get("twitter:image") ||
    metaMap.get("image") ||
    "";
  const rawAuthor =
    metaMap.get("author") || metaMap.get("article:author") || "";

  return {
    title: normalizeInlineText(rawTitle),
    summary: normalizeInlineText(rawSummary),
    imageUrl: resolveHttpUrl(rawImage, baseUrl),
    author: normalizeInlineText(rawAuthor),
  };
}

/**
 * Extracts title, summary, and cover image URL from HTML (`<title>`, `og:*`, `msg_cdn_url`)
 * and decodes common HTML entities.
 *
 * @param {string} html
 * @param {string} [baseUrl='']
 * @returns {{ title: string, summary: string, imageUrl: string }}
 */
export function parseHtmlMeta(html, baseUrl = "") {
  const parsed = parseFullHtmlMeta(html, baseUrl);
  return {
    title: parsed.title,
    summary: parsed.summary,
    imageUrl: parsed.imageUrl,
  };
}

function decodeTextBuffer(buf, contentType) {
  let charset = "";
  const ctMatch = String(contentType || "").match(/charset\s*=\s*["']?([A-Za-z0-9_-]+)/i);
  if (ctMatch) {
    charset = ctMatch[1].toLowerCase();
  } else {
    const head = buf.subarray(0, 2048).toString("latin1");
    const metaMatch = head.match(/charset\s*=\s*["']?([A-Za-z0-9_-]+)/i);
    if (metaMatch) {
      charset = metaMatch[1].toLowerCase();
    }
  }
  if (charset) {
    try {
      return new TextDecoder(charset).decode(buf);
    } catch {
      // Fallback to UTF-8 if unrecognized label
    }
  }
  return buf.toString("utf8");
}

function decompressResponseBuffer(buf, contentEncoding) {
  const enc = String(contentEncoding || "").trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") {
    return zlib.gunzipSync(buf);
  }
  if (enc === "deflate") {
    return zlib.inflateSync(buf);
  }
  if (enc === "br") {
    return zlib.brotliDecompressSync(buf);
  }
  return buf;
}

const DIRECT_HTTP_AGENT = new http.Agent({ proxyEnv: {} });
const DIRECT_HTTPS_AGENT = new https.Agent({ proxyEnv: {} });

/**
 * Direct HTTP(S) fetch using `node:http` / `node:https` with zero proxy injection.
 */
export async function directFetch(url, options = {}) {
  const maxRedirects = options.redirect === "manual" ? 0 : 5;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HTTP_TIMEOUT_MS;

  let currentUrl = String(url);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (options.signal?.aborted) {
      throw new Error("Request aborted");
    }

    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }

    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    const response = await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      const succeed = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };

      const req = transport.request(
        parsed,
        {
          method: options.method || "GET",
          agent: isHttps ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT,
          headers: {
            "accept-encoding": "gzip, deflate, br",
            ...(options.headers || {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            succeed({
              status: res.statusCode || 0,
              headers: res.headers,
              rawBuf: Buffer.concat(chunks),
            });
          });
          res.on("error", fail);
        },
      );

      // Register error listener immediately before any abort/timeout hook can destroy(req)
      req.on("error", fail);
      req.on("timeout", () => {
        req.destroy(new Error(`Direct request timed out after ${timeoutMs}ms`));
      });

      if (options.signal) {
        const onAbort = () => req.destroy(new Error("Request aborted"));
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
        req.on("close", () => {
          options.signal.removeEventListener("abort", onAbort);
        });
      }

      req.end();
    });

    const isRedirect =
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.location;
    if (isRedirect && hop < maxRedirects) {
      currentUrl = new URL(response.headers.location, currentUrl).href;
      continue;
    }

    let bodyBuf = response.rawBuf;
    try {
      bodyBuf = decompressResponseBuffer(
        bodyBuf,
        response.headers["content-encoding"],
      );
    } catch {
      // keep raw buffer if server misreported encoding
    }

    const headerMap = new Map(
      Object.entries(response.headers).map(([k, v]) => [
        k.toLowerCase(),
        Array.isArray(v) ? v.join(", ") : String(v ?? ""),
      ]),
    );

    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      url: currentUrl,
      headers: {
        get(name) {
          return headerMap.get(String(name).toLowerCase()) ?? null;
        },
      },
      async text() {
        return decodeTextBuffer(bodyBuf, headerMap.get("content-type"));
      },
      async json() {
        return JSON.parse(decodeTextBuffer(bodyBuf, headerMap.get("content-type")));
      },
      async arrayBuffer() {
        return bodyBuf.buffer.slice(
          bodyBuf.byteOffset,
          bodyBuf.byteOffset + bodyBuf.byteLength,
        );
      },
    };
  }

  throw new Error(`Too many redirects while fetching ${url}`);
}

async function defaultRunScraper(platform, url, coverOutPath, timeoutSec = DEFAULT_SCRAPE_TIMEOUT_SEC) {
  const scraperPath = path.resolve(import.meta.dirname, "scraper.py");
  const parsedSec = Number(timeoutSec);
  const safeTimeoutSec = Number.isFinite(parsedSec) && parsedSec > 0
    ? Math.min(DEFAULT_SCRAPE_TIMEOUT_SEC, Math.max(1, Number(parsedSec.toFixed(2))))
    : DEFAULT_SCRAPE_TIMEOUT_SEC;
  const timeoutMs = Math.ceil(safeTimeoutSec * 1000) + 2000;
  const scriptArgs = [
    scraperPath,
    "--platform",
    String(platform),
    "--url",
    String(url),
    "--cover-out",
    String(coverOutPath),
    "--timeout",
    String(safeTimeoutSec),
  ];

  let stdout = "";
  try {
    const res = await execFileAsync(
      "uvx",
      ["--with", "playwright", "python", ...scriptArgs],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      const pyRes = await execFileAsync("python", scriptArgs, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      stdout = pyRes.stdout;
    } else if (err && typeof err.stdout === "string" && err.stdout.trim()) {
      stdout = err.stdout;
    } else {
      throw err;
    }
  }

  const lines = String(stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || "";
  if (!lastLine) {
    throw new Error("Scraper returned empty output");
  }
  return JSON.parse(lastLine);
}

function extFromImageResponse(contentType, imageUrl) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (ct === "image/png") return ".png";
  if (ct === "image/webp") return ".webp";
  if (ct === "image/gif") return ".gif";
  if (ct === "image/jpeg" || ct === "image/jpg") return ".jpg";

  try {
    const pathname = new URL(imageUrl).pathname.toLowerCase();
    const ext = path.extname(pathname);
    if ([".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) {
      return ext === ".jpeg" ? ".jpg" : ext;
    }
  } catch {
    // ignore URL parse error
  }
  return ".jpg";
}

function buildCoverPath(coversDir, itemId, ext = ".jpg") {
  const safeId = sanitizeFilename(String(itemId || "cover"), "cover");
  return assertPathWithin(path.join(coversDir, `${safeId}${ext}`), [coversDir]);
}

async function fetchWithTimeout(fetchFn, url, init = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new Error("Request aborted");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
      timeoutMs,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

async function downloadCoverImage(
  fetchFn,
  imageUrl,
  referer,
  coversDir,
  itemId,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
) {
  const safeUrl = resolveHttpUrl(imageUrl, referer);
  if (!safeUrl) {
    return "";
  }

  const res = await fetchWithTimeout(
    fetchFn,
    safeUrl,
    {
      headers: {
        "user-agent": DESKTOP_UA,
        ...(referer ? { referer } : {}),
      },
      redirect: "follow",
    },
    timeoutMs,
  );
  if (!res.ok) {
    throw new Error(`Cover download failed: HTTP ${res.status}`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0) {
    throw new Error("Downloaded cover image is empty");
  }

  const head = buf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype") || head.startsWith("<html")) {
    throw new Error("Cover URL returned HTML instead of an image");
  }

  const ext = extFromImageResponse(res.headers?.get?.("content-type"), safeUrl);
  const dest = buildCoverPath(coversDir, itemId, ext);
  ensureDirs([coversDir]);
  writeFileSync(dest, buf);
  return dest;
}

async function enrichBilibili(
  current,
  config,
  fetchFn,
  budgetMs = DEFAULT_SCRAPE_TIMEOUT_SEC * 1000,
) {
  const deadline =
    Date.now() +
    Math.max(1000, Number(budgetMs) || DEFAULT_SCRAPE_TIMEOUT_SEC * 1000);
  const remainingMs = () => deadline - Date.now();

  let bvid = current.url.match(BV_RE)?.[1] || "";
  if (!bvid) {
    const res = await fetchWithTimeout(
      fetchFn,
      current.url,
      {
        headers: { "user-agent": MOBILE_UA },
        redirect: "follow",
      },
      Math.max(500, remainingMs()),
    );
    const candidates = [res.url || "", res.headers?.get?.("location") || ""];
    for (const candidate of candidates) {
      const m = candidate.match(BV_RE);
      if (m) {
        bvid = m[1];
        break;
      }
    }
    if (!bvid && res.ok) {
      const html = await res.text();
      bvid = html.match(BV_RE)?.[1] || "";
    }
  }

  if (!bvid) {
    throw new Error(`Could not extract Bilibili BV ID from ${current.url}`);
  }

  const apiTimeout = remainingMs();
  if (apiTimeout <= 0) {
    throw new Error("Bilibili enrichment timed out before API call");
  }

  const apiRes = await fetchWithTimeout(
    fetchFn,
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    {
      headers: {
        "user-agent": DESKTOP_UA,
        referer: "https://www.bilibili.com/",
        accept: "application/json",
      },
    },
    apiTimeout,
  );
  if (!apiRes.ok) {
    throw new Error(`Bilibili API HTTP ${apiRes.status}`);
  }

  const payload = await apiRes.json();
  if (!payload || payload.code !== 0 || !payload.data) {
    throw new Error(
      `Bilibili API error ${payload?.code ?? "unknown"}: ${payload?.message || "no data"}`,
    );
  }

  const info = payload.data;
  const title = normalizeInlineText(info.title || "");
  const author = normalizeInlineText(info.owner?.name || "");
  const summary = String(info.desc || "").trim();
  const picUrl = resolveHttpUrl(info.pic || "", "https://www.bilibili.com/");

  let coverPath = current.cover_path;
  if (picUrl) {
    const coverTimeout = remainingMs();
    if (coverTimeout <= 0) {
      throw new Error("Bilibili enrichment timed out before cover download");
    }
    coverPath = await downloadCoverImage(
      fetchFn,
      picUrl,
      "https://www.bilibili.com/",
      config.coversDir,
      current.id,
      coverTimeout,
    );
  }

  return {
    title: title || current.title,
    summary: summary || current.summary,
    author: author || current.author,
    cover_path: coverPath,
  };
}

async function enrichViaScraper(
  platform,
  current,
  config,
  scraperFn,
  timeoutSec = DEFAULT_SCRAPE_TIMEOUT_SEC,
) {
  const safeTimeoutSec = Number(timeoutSec);
  if (!Number.isFinite(safeTimeoutSec) || safeTimeoutSec <= 0) {
    throw new Error(`Enrichment timed out before running ${platform} scraper`);
  }
  ensureDirs([config.coversDir]);
  const coverOutPath = buildCoverPath(config.coversDir, current.id, ".jpg");
  const result = await scraperFn(
    platform,
    current.url,
    coverOutPath,
    Math.min(DEFAULT_SCRAPE_TIMEOUT_SEC, Number(safeTimeoutSec.toFixed(2))),
  );
  if (!result || result.ok !== true) {
    throw new Error(result?.error || `Scraper failed for ${platform}`);
  }

  const nextCoverPath = result.coverPath
    ? assertPathWithin(result.coverPath, [config.coversDir])
    : current.cover_path;

  return {
    title: normalizeInlineText(result.title) || current.title,
    summary: String(result.summary || "").trim() || current.summary,
    author: normalizeInlineText(result.author) || current.author,
    cover_path: nextCoverPath,
  };
}

async function enrichHtmlLink(
  platform,
  current,
  config,
  fetchFn,
  scraperFn,
  budgetMs = DEFAULT_SCRAPE_TIMEOUT_SEC * 1000,
) {
  const canFallbackToGeneric =
    platform === "xiaohongshu" || platform === "kuaishou";
  const deadline = Date.now() + Math.max(1000, Number(budgetMs) || DEFAULT_SCRAPE_TIMEOUT_SEC * 1000);
  const remainingMs = () => deadline - Date.now();

  let directErr = null;
  let parsed = null;
  let finalUrl = current.url;

  const directAttemptMs = canFallbackToGeneric
    ? Math.min(6000, Math.max(500, remainingMs()))
    : Math.max(500, remainingMs());

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      current.url,
      {
        headers: {
          "user-agent": DESKTOP_UA,
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        redirect: "follow",
      },
      directAttemptMs,
    );
    finalUrl = res.url || current.url;
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    parsed = parseFullHtmlMeta(html, finalUrl);
  } catch (err) {
    directErr = err;
  }

  const looksBlocked =
    parsed &&
    CAPTCHA_RE.test(parsed.title) &&
    !parsed.imageUrl;
  const incompleteForFallback =
    !parsed || !parsed.title || !parsed.imageUrl || looksBlocked;

  if (canFallbackToGeneric && (directErr || incompleteForFallback)) {
    const remMs = remainingMs();
    if (remMs < 1000) {
      throw new Error(
        `Enrichment timed out after direct attempt (${directErr ? directErr.message : "incomplete metadata"})`,
      );
    }
    return enrichViaScraper(
      "generic",
      current,
      config,
      scraperFn,
      remMs / 1000,
    );
  }

  if (directErr) {
    throw directErr;
  }

  if (looksBlocked || (!parsed.title && !parsed.imageUrl)) {
    throw new Error(
      looksBlocked
        ? "Verification or anti-bot page encountered"
        : "No metadata or cover image extracted from HTML",
    );
  }

  let coverPath = current.cover_path;
  if (parsed.imageUrl) {
    const remMs = remainingMs();
    if (remMs <= 0) {
      throw new Error("Enrichment timed out before cover download");
    }
    coverPath = await downloadCoverImage(
      fetchFn,
      parsed.imageUrl,
      finalUrl,
      config.coversDir,
      current.id,
      remMs,
    );
  }

  return {
    title: parsed.title || current.title,
    summary: parsed.summary || current.summary,
    author: parsed.author || current.author,
    cover_path: coverPath,
  };
}

/**
 * Creates the local media/metadata enricher with bounded concurrency (max 2).
 *
 * @param {{
 *   config: ReturnType<import('./config.js').loadDesktopConfig>,
 *   store: ReturnType<import('./db.js').openLocalDb>,
 *   onUpdated?: (item: object) => void | Promise<void>,
 *   fetchImpl?: typeof fetch,
 *   runScraper?: (platform: string, url: string, coverOutPath: string, timeoutSec?: number) => Promise<object>,
 *   mediaTools?: {
 *     extractVideoPosterAndMeta?: typeof extractVideoPosterAndMeta,
 *     ensureImagePreview?: typeof ensureImagePreview,
 *   }
 * }} options
 */
export function createEnricher({
  config,
  store,
  onUpdated,
  fetchImpl,
  runScraper,
  mediaTools,
  scrapeTimeoutMs,
}) {
  const fetchFn = typeof fetchImpl === "function" ? fetchImpl : directFetch;
  const scraperFn =
    typeof runScraper === "function" ? runScraper : defaultRunScraper;
  const totalBudgetMs =
    Number.isFinite(scrapeTimeoutMs) && scrapeTimeoutMs > 0
      ? Math.min(DEFAULT_SCRAPE_TIMEOUT_SEC * 1000, scrapeTimeoutMs)
      : DEFAULT_SCRAPE_TIMEOUT_SEC * 1000;
  const extractVideo =
    typeof mediaTools?.extractVideoPosterAndMeta === "function"
      ? mediaTools.extractVideoPosterAndMeta
      : extractVideoPosterAndMeta;
  const ensurePreview =
    typeof mediaTools?.ensureImagePreview === "function"
      ? mediaTools.ensureImagePreview
      : ensureImagePreview;

  let activeCount = 0;
  const pendingQueue = [];
  const inFlightById = new Map();

  async function notifyUpdated(updatedItem) {
    if (typeof onUpdated === "function" && updatedItem) {
      try {
        await onUpdated(updatedItem);
      } catch {
        // Listener errors must never destabilize the enrichment worker
      }
    }
  }

  async function enrichNow(item) {
    const current =
      (typeof store?.getItem === "function" ? store.getItem(item.id) : null) ||
      item;

    try {
      let patch;

      if (current.kind === "video") {
        ensureDirs([config.coversDir]);
        const coverOutPath = buildCoverPath(config.coversDir, current.id, ".jpg");
        const meta = await extractVideo(current.local_path, coverOutPath);
        patch = {
          cover_path: meta.coverPath || current.cover_path,
          duration_sec: Number(meta.durationSec ?? 0),
          width: Number(meta.width ?? 0),
          height: Number(meta.height ?? 0),
          enrich_status: "done",
          enrich_error: "",
        };
      } else if (current.kind === "image") {
        ensureDirs([config.previewsDir]);
        const preview = await ensurePreview(
          current.local_path,
          config.previewsDir,
          current.id,
        );
        patch = {
          preview_path: preview.previewPath || "",
          width: Number(preview.width ?? 0),
          height: Number(preview.height ?? 0),
          enrich_status: "done",
          enrich_error: "",
        };
      } else if (current.kind === "link") {
        if (!current.url) {
          throw new Error("Link item has empty URL");
        }
        const platform =
          current.platform || detectDomesticPlatform(current.url) || "web";

        let linkPatch;
        if (platform === "bilibili") {
          linkPatch = await enrichBilibili(current, config, fetchFn, totalBudgetMs);
        } else if (platform === "douyin" || platform === "wechat_channel") {
          linkPatch = await enrichViaScraper(
            platform,
            current,
            config,
            scraperFn,
            totalBudgetMs / 1000,
          );
        } else {
          linkPatch = await enrichHtmlLink(
            platform,
            current,
            config,
            fetchFn,
            scraperFn,
            totalBudgetMs,
          );
        }

        patch = {
          ...linkPatch,
          enrich_status: "done",
          enrich_error: "",
        };
      } else {
        patch = {
          enrich_status: "done",
          enrich_error: "",
        };
      }

      const updated = store.updateEnrichment(current.id, patch);
      if (updated) {
        await notifyUpdated(updated);
      }
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = store.updateEnrichment(current.id, {
        enrich_status: "failed",
        enrich_error: msg,
      });
      if (failed) {
        await notifyUpdated(failed);
      }
      return failed;
    }
  }

  function pump() {
    while (activeCount < MAX_CONCURRENCY && pendingQueue.length > 0) {
      const job = pendingQueue.shift();
      activeCount += 1;

      Promise.resolve()
        .then(() => enrichNow(job.item))
        .then(
          (res) => job.resolve(res),
          () => job.resolve(null),
        )
        .finally(() => {
          inFlightById.delete(job.item.id);
          activeCount -= 1;
          pump();
        });
    }
  }

  function enqueue(item) {
    if (!item || !item.id) {
      return Promise.resolve(null);
    }
    const existing = inFlightById.get(item.id);
    if (existing) {
      return existing;
    }

    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    inFlightById.set(item.id, promise);
    pendingQueue.push({ item, resolve: resolveFn });
    pump();
    return promise;
  }

  return {
    enqueue,
    enrichNow,
  };
}
