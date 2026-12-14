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

const SHARE_BOILERPLATE_PATTERNS = [
  /^\s*\d+\.\d+\s+(?:[A-Za-z0-9@._:/-]+\s+){0,3}(?=(?:复[@a-z]*制|长按|打开|复制|看看|https?:))/iu,
  /复[@a-z]*制打开抖音(?:[，,\s]*看看|[，,\s]*搜索)?/gu,
  /长按复制此条消息[，,\s]*打开抖音搜索(?:[，,\s]*直接观看视频)?/gu,
  /复制此链接[，,\s]*打开抖音搜索(?:[，,\s]*直接观看视频)?/gu,
  /打开抖音(?:[，,\s]*看看|[，,\s]*搜索)?/gu,
  /点击链接直接打开/gu,
  /直接观看视频[！!]?/gu,
  /复制后打开[【\[]?小红书[】\]]?(?:App)?(?:查看精彩内容)?[！!]?/gu,
  /复制本条信息[，,\s]*打开[【\[]?小红书[】\]]?(?:查看)?/gu,
  /打开[【\[]?小红书[】\]]?(?:App)?/gu,
  /长按复制此口令打开快手/gu,
  /来快手发现更多精彩/gu,
  /打开快手/gu,
  /打开(?:B站|哔哩哔哩)/gu,
  /查看精彩内容[！!]?/gu,
];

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
 * Maps a URL to one of the supported domestic platforms or generic `'web'`.
 * Returns `''` when the input is empty or not a valid HTTP(S) URL.
 *
 * @param {string} url
 * @returns {'douyin'|'wechat_channel'|'wechat_article'|'bilibili'|'xiaohongshu'|'kuaishou'|'web'|''}
 */
export function detectDomesticPlatform(url) {
  if (typeof url !== "string" || url.trim().length === 0) {
    return "";
  }

  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return "";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "";
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();

  if (matchesHost(host, "douyin.com") || matchesHost(host, "iesdouyin.com")) {
    return "douyin";
  }
  if (
    matchesHost(host, "channels.weixin.qq.com") ||
    (matchesHost(host, "weixin.qq.com") && path.startsWith("/sph/"))
  ) {
    return "wechat_channel";
  }
  if (matchesHost(host, "mp.weixin.qq.com")) {
    return "wechat_article";
  }
  if (
    matchesHost(host, "b23.tv") ||
    matchesHost(host, "bilibili.com") ||
    matchesHost(host, "bili2233.cn")
  ) {
    return "bilibili";
  }
  if (matchesHost(host, "xhslink.com") || matchesHost(host, "xiaohongshu.com")) {
    return "xiaohongshu";
  }
  if (
    matchesHost(host, "kuaishou.com") ||
    matchesHost(host, "chenzhongtech.com") ||
    matchesHost(host, "kwai.com")
  ) {
    return "kuaishou";
  }

  return "web";
}

/**
 * Extracts the first HTTP(S) URL from noisy share copy and strips trailing
 * Chinese punctuation, quotes, and unmatched brackets.
 *
 * @param {string} rawText
 * @returns {string}
 */
export function extractCleanUrl(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return "";
  }

  const match = rawText.match(URL_CANDIDATE_RE);
  if (!match) {
    return "";
  }

  const candidate = stripTrailingPunctuation(match[0]);
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return candidate;
  } catch {
    return "";
  }
}

function buildTitleFromText(text, fallback) {
  let cleaned = text;
  for (const pattern of SHARE_BOILERPLATE_PATTERNS) {
    cleaned = cleaned.replace(pattern, " ");
  }

  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(
      /^[\s，,。\.！!？?；;：:、（）()「」『』《》"'“”‘’~-]+|[\s，,。\.！!？?；;：:、（）()「」『』《》"'“”‘’~-]+$/g,
      "",
    )
    .trim();

  if (!cleaned) {
    return fallback;
  }

  if (cleaned.length > 120) {
    return `${cleaned.slice(0, 119).trimEnd()}…`;
  }
  return cleaned;
}

/**
 * Parses shared text or domestic platform copy into a normalized link or text item.
 *
 * @param {string} rawText
 * @returns {{ kind: 'link'|'text', url: string, platform: string, title: string, textContent: string }}
 */
export function parseShareText(rawText) {
  const normalized =
    typeof rawText === "string" ? rawText.replace(/\r\n/g, "\n").trim() : "";

  if (!normalized) {
    return {
      kind: "text",
      url: "",
      platform: "",
      title: "",
      textContent: "",
    };
  }

  const url = extractCleanUrl(normalized);
  if (!url) {
    const firstLine =
      normalized
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) || normalized;
    return {
      kind: "text",
      url: "",
      platform: "",
      title: buildTitleFromText(firstLine, normalized.slice(0, 80)),
      textContent: normalized,
    };
  }

  const platform = detectDomesticPlatform(url);
  const withoutUrl = normalized.replace(url, " ");
  const title = buildTitleFromText(withoutUrl, url);

  return {
    kind: "link",
    url,
    platform,
    title,
    textContent: normalized,
  };
}
