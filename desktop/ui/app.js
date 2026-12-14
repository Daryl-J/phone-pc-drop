import { generateQrSvg } from "./qr.js";

const PLATFORM_LABELS = Object.freeze({
  douyin: "抖音",
  wechat_channel: "微信视频号",
  wechat_article: "公众号",
  bilibili: "B站",
  xiaohongshu: "小红书",
  kuaishou: "快手",
  web: "网页链接",
});

const state = {
  items: [],
  kind: "",
  q: "",
  syncStatus: null,
  sseConnected: false,
  dropDir: "",
  coverVersions: new Map(),
  pendingCoverItemId: null,
  activeVideoItem: null,
  activeImageItem: null,
  activeTextItem: null,
  pendingDeleteItem: null,
  settings: null,
  pairData: null,
  pairMode: "web",
  pairCountdownTimer: null,
};

const els = {
  itemCountBadge: document.getElementById("itemCountBadge"),
  searchInput: document.getElementById("searchInput"),
  syncStatusPill: document.getElementById("syncStatusPill"),
  syncDot: document.getElementById("syncDot"),
  syncStatusText: document.getElementById("syncStatusText"),
  syncNowBtn: document.getElementById("syncNowBtn"),
  openDropDirBtn: document.getElementById("openDropDirBtn"),
  pairQrBtn: document.getElementById("pairQrBtn"),
  settingsBtn: document.getElementById("settingsBtn"),
  categoryTabs: document.getElementById("categoryTabs"),
  dropDirHint: document.getElementById("dropDirHint"),

  setupBanner: document.getElementById("setupBanner"),
  openSettingsFromBannerBtn: document.getElementById("openSettingsFromBannerBtn"),
  cardsGrid: document.getElementById("cardsGrid"),
  emptyState: document.getElementById("emptyState"),
  emptyTitle: document.getElementById("emptyTitle"),
  emptyDesc: document.getElementById("emptyDesc"),
  coverFileInput: document.getElementById("coverFileInput"),

  videoDialog: document.getElementById("videoDialog"),
  videoDialogTitle: document.getElementById("videoDialogTitle"),
  closeVideoBtn: document.getElementById("closeVideoBtn"),
  videoPlayer: document.getElementById("videoPlayer"),
  videoErrorFallback: document.getElementById("videoErrorFallback"),
  fallbackSystemPlayBtn: document.getElementById("fallbackSystemPlayBtn"),
  videoMetaInfo: document.getElementById("videoMetaInfo"),
  videoShowFolderBtn: document.getElementById("videoShowFolderBtn"),
  videoSystemPlayBtn: document.getElementById("videoSystemPlayBtn"),

  imageDialog: document.getElementById("imageDialog"),
  imageDialogTitle: document.getElementById("imageDialogTitle"),
  closeImageBtn: document.getElementById("closeImageBtn"),
  lightboxImage: document.getElementById("lightboxImage"),
  imageErrorFallback: document.getElementById("imageErrorFallback"),
  fallbackSystemImageBtn: document.getElementById("fallbackSystemImageBtn"),
  imageMetaInfo: document.getElementById("imageMetaInfo"),
  imageCopyBtn: document.getElementById("imageCopyBtn"),
  imageShowFolderBtn: document.getElementById("imageShowFolderBtn"),
  imageOpenExternalBtn: document.getElementById("imageOpenExternalBtn"),

  textDialog: document.getElementById("textDialog"),
  textDialogTitle: document.getElementById("textDialogTitle"),
  closeTextBtn: document.getElementById("closeTextBtn"),
  textDialogContent: document.getElementById("textDialogContent"),
  textMetaInfo: document.getElementById("textMetaInfo"),
  textCopyBtn: document.getElementById("textCopyBtn"),

  deleteDialog: document.getElementById("deleteDialog"),
  closeDeleteBtn: document.getElementById("closeDeleteBtn"),
  deleteItemSummary: document.getElementById("deleteItemSummary"),
  deleteFileRow: document.getElementById("deleteFileRow"),
  deleteFileCheckbox: document.getElementById("deleteFileCheckbox"),
  deleteNoFileHint: document.getElementById("deleteNoFileHint"),
  cancelDeleteBtn: document.getElementById("cancelDeleteBtn"),
  confirmDeleteBtn: document.getElementById("confirmDeleteBtn"),

  pairDialog: document.getElementById("pairDialog"),
  closePairBtn: document.getElementById("closePairBtn"),
  pairModeWebBtn: document.getElementById("pairModeWebBtn"),
  pairModeApkBtn: document.getElementById("pairModeApkBtn"),
  pairQrStage: document.getElementById("pairQrStage"),
  pairQrContainer: document.getElementById("pairQrContainer"),
  pairQrOverlay: document.getElementById("pairQrOverlay"),
  pairOverlayRefreshBtn: document.getElementById("pairOverlayRefreshBtn"),
  pairAlert: document.getElementById("pairAlert"),
  pairCountdownText: document.getElementById("pairCountdownText"),
  pairModeHint: document.getElementById("pairModeHint"),
  pairOpenSettingsBtn: document.getElementById("pairOpenSettingsBtn"),
  refreshPairBtn: document.getElementById("refreshPairBtn"),

  settingsDialog: document.getElementById("settingsDialog"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  settingsForm: document.getElementById("settingsForm"),
  settingsApiUrlInput: document.getElementById("settingsApiUrlInput"),
  settingsApiTokenInput: document.getElementById("settingsApiTokenInput"),
  settingsToggleTokenBtn: document.getElementById("settingsToggleTokenBtn"),
  settingsTokenHelp: document.getElementById("settingsTokenHelp"),
  settingsDropDirInput: document.getElementById("settingsDropDirInput"),
  settingsStatusAlert: document.getElementById("settingsStatusAlert"),
  cancelSettingsBtn: document.getElementById("cancelSettingsBtn"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),

  toast: document.getElementById("toast"),
};

let toastTimer = null;
let searchDebounceTimer = null;
let eventSource = null;

function showToast(message) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.dataset.visible = "true";
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    els.toast.dataset.visible = "false";
  }, 2600);
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  const mb = value / (1024 * 1024);
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (!total) return "";
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - num) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const date = new Date(num);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (date.toDateString() === now.toDateString()) {
    return `今天 ${hh}:${mm}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

function isHeicImage(item) {
  const nameOrPath = String(item.local_path || item.original_filename || "");
  const mime = String(item.mime_type || "").toLowerCase();
  return /\.(heic|heif)$/i.test(nameOrPath) || mime.includes("heic") || mime.includes("heif");
}

function mediaUrlFor(item, { preview = false } = {}) {
  const v = state.coverVersions.get(item.id) || item.synced_at || 1;
  const suffix = preview ? `?preview=1&v=${v}` : `?v=${v}`;
  return `/api/local/media/${encodeURIComponent(item.id)}${suffix}`;
}

function coverUrlFor(item) {
  const v = state.coverVersions.get(item.id) || item.synced_at || 1;
  return `/api/local/cover/${encodeURIComponent(item.id)}?v=${v}`;
}

function displayTitle(item) {
  if (item.kind === "link") {
    return item.title || item.url || "平台链接";
  }
  if (item.kind === "text") {
    const raw = String(item.title || "").trim();
    if (raw) return raw;
    const firstLine = String(item.text_content || "").split(/\r?\n/)[0] || "";
    return firstLine.trim() || "文本便签";
  }
  return item.original_filename || item.title || "未命名文件";
}

function safeHostFromUrl(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function copyTextToClipboard(text) {
  const str = String(text || "");
  if (!str) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = str;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, { cache: "no-store", ...options });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data;
}

function updateSetupBanner() {
  if (!els.setupBanner) return;
  const configured =
    state.settings !== null
      ? Boolean(state.settings.configured)
      : state.syncStatus
        ? Boolean(state.syncStatus.configured)
        : true;
  els.setupBanner.hidden = configured;
}

function updateSyncIndicator() {
  const s = state.syncStatus;
  if (state.dropDir) {
    els.dropDirHint.textContent = state.dropDir;
    els.dropDirHint.title = `本地落盘目录：${state.dropDir}`;
  }

  updateSetupBanner();

  if (!s) {
    els.syncDot.dataset.state = state.sseConnected ? "ok" : "idle";
    els.syncStatusText.textContent = state.sseConnected ? "实时已连接" : "连接中…";
    return;
  }

  if (s.running) {
    els.syncDot.dataset.state = "syncing";
    els.syncStatusText.textContent = "正在同步…";
  } else if (!s.configured) {
    els.syncDot.dataset.state = "warn";
    els.syncStatusText.textContent = "待配置口令";
  } else if (s.lastError) {
    els.syncDot.dataset.state = "error";
    els.syncStatusText.textContent = "同步异常";
  } else if (!state.sseConnected) {
    els.syncDot.dataset.state = "warn";
    els.syncStatusText.textContent = "重连中…";
  } else {
    els.syncDot.dataset.state = "ok";
    els.syncStatusText.textContent = "实时同步中";
  }

  const parts = [];
  if (s.lastSuccessAt) {
    parts.push(`最近成功：${formatTime(s.lastSuccessAt)}`);
  }
  if (s.lastError) {
    parts.push(`最近错误：${s.lastError}`);
  }
  if (typeof s.pendingCount === "number" && s.pendingCount > 0) {
    parts.push(`云端待拉取：${s.pendingCount}`);
  }
  els.syncStatusPill.title = parts.join(" · ") || "本地服务运行正常";
}

function setPairAlert(message = "", tone = "warning", showSettingsShortcut = false) {
  if (!message) {
    els.pairAlert.hidden = true;
    els.pairAlert.textContent = "";
    els.pairOpenSettingsBtn.hidden = true;
    return;
  }
  els.pairAlert.dataset.tone = tone;
  els.pairAlert.textContent = message;
  els.pairAlert.hidden = false;
  els.pairOpenSettingsBtn.hidden = !showSettingsShortcut;
}

function stopPairCountdown() {
  if (state.pairCountdownTimer !== null) {
    clearInterval(state.pairCountdownTimer);
    state.pairCountdownTimer = null;
  }
}

function renderPairQr() {
  const data = state.pairData;
  if (!data) {
    els.pairQrContainer.innerHTML = "";
    return;
  }
  const targetUrl = state.pairMode === "apk" ? data.apkUrl : data.webUrl;
  els.pairQrContainer.innerHTML = generateQrSvg(targetUrl, { size: 240, margin: 4 });
  els.pairModeWebBtn.setAttribute("aria-selected", String(state.pairMode === "web"));
  els.pairModeApkBtn.setAttribute("aria-selected", String(state.pairMode === "apk"));
  els.pairModeHint.textContent =
    state.pairMode === "apk"
      ? "请使用桌面直传安卓 App 内的「扫码配对」扫描，90 秒内单次有效。"
      : "打开手机相机或浏览器扫码即可自动配对网页端，90 秒内单次有效。";
}

function updatePairCountdownTick() {
  const data = state.pairData;
  if (!data || !data.expiresAt) {
    return;
  }
  const remainingSec = Math.max(0, Math.ceil((data.expiresAt - Date.now()) / 1000));
  if (remainingSec <= 0) {
    els.pairQrStage.dataset.expired = "true";
    els.pairQrOverlay.hidden = false;
    els.pairCountdownText.dataset.state = "expired";
    els.pairCountdownText.textContent = "二维码已过期（90 秒超时），请点击刷新重新生成";
    stopPairCountdown();
  } else {
    els.pairQrStage.dataset.expired = "false";
    els.pairQrOverlay.hidden = true;
    els.pairCountdownText.dataset.state = "active";
    els.pairCountdownText.textContent = `有效期剩余 ${remainingSec} 秒 · 扫码后立即失效`;
  }
}

async function fetchAndRenderPairCode() {
  stopPairCountdown();
  setPairAlert("");
  state.pairData = null;
  els.pairQrContainer.innerHTML = "";
  els.pairQrStage.dataset.expired = "false";
  els.pairQrOverlay.hidden = true;
  els.pairCountdownText.dataset.state = "active";
  els.pairCountdownText.textContent = "正在生成一次性二维码…";
  els.refreshPairBtn.disabled = true;
  els.pairOverlayRefreshBtn.disabled = true;

  try {
    const data = await apiJson("/api/local/pair-code", { method: "POST" });
    const ttlMs = (Number(data.ttlSec) || 90) * 1000;
    const localExpiresAt = Date.now() + ttlMs;
    state.pairData = {
      ...data,
      expiresAt: localExpiresAt,
    };
    renderPairQr();
    updatePairCountdownTick();
    state.pairCountdownTimer = setInterval(updatePairCountdownTick, 500);
  } catch (err) {
    els.pairCountdownText.dataset.state = "expired";
    els.pairCountdownText.textContent = "未能生成配对二维码";
    const msg = err?.message || "生成配对码失败";
    const needSettings = /设置|口令|401|400/.test(msg);
    setPairAlert(msg, "danger", needSettings);
  } finally {
    els.refreshPairBtn.disabled = false;
    els.pairOverlayRefreshBtn.disabled = false;
  }
}

function openPairDialog() {
  state.pairMode = "web";
  els.pairModeWebBtn.setAttribute("aria-selected", "true");
  els.pairModeApkBtn.setAttribute("aria-selected", "false");
  els.pairDialog.showModal();
  void fetchAndRenderPairCode();
}

function setSettingsAlert(message = "", tone = "info") {
  if (!message) {
    els.settingsStatusAlert.hidden = true;
    els.settingsStatusAlert.textContent = "";
    return;
  }
  els.settingsStatusAlert.dataset.tone = tone;
  els.settingsStatusAlert.textContent = message;
  els.settingsStatusAlert.hidden = false;
}

async function loadSettings() {
  try {
    const data = await apiJson("/api/local/settings");
    state.settings = data;
    if (data.dropDir) {
      state.dropDir = data.dropDir;
    }
    updateSyncIndicator();
    return data;
  } catch {
    return null;
  }
}

async function openSettingsDialog() {
  setSettingsAlert("");
  els.settingsApiTokenInput.value = "";
  els.settingsApiTokenInput.type = "password";
  els.settingsToggleTokenBtn.textContent = "显示";

  const latest = (await loadSettings()) || state.settings;
  if (latest) {
    els.settingsApiUrlInput.value = latest.apiUrl || "";
    els.settingsDropDirInput.value = latest.dropDir || state.dropDir || "";
    els.settingsApiTokenInput.placeholder = latest.hasToken
      ? "已配置访问口令（留空则保持当前口令不变）"
      : "请输入部署时配置的 DROP_API_TOKEN";
    els.settingsTokenHelp.textContent = latest.hasToken
      ? "已存在已保存口令；如需更换请填入新口令，不改则留空"
      : "首次使用需填写访问口令，保存后写入本机配置目录";
  }

  els.settingsDialog.showModal();
}

function matchesFilter(item) {
  if (state.kind && item.kind !== state.kind) {
    return false;
  }
  const q = state.q.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const haystack = [
    item.title,
    item.summary,
    item.author,
    item.original_filename,
    item.text_content,
    item.platform,
    item.url,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return haystack.includes(q);
}

function sortItemsInPlace(list) {
  list.sort((a, b) => {
    const ca = Number(b.created_at || 0) - Number(a.created_at || 0);
    if (ca !== 0) return ca;
    return Number(b.synced_at || 0) - Number(a.synced_at || 0);
  });
}

function makeButton(label, className, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

function createEditorialPoster(item, { badgeLabel, statusLabel, footnote } = {}) {
  const poster = document.createElement("div");
  poster.className = "editorial-poster";

  const kicker = document.createElement("div");
  kicker.className = "editorial-poster-kicker";

  if (badgeLabel) {
    const badge = document.createElement("span");
    badge.className = "platform-badge";
    if (item.kind === "link" && item.platform) {
      badge.dataset.platform = item.platform;
    }
    badge.textContent = badgeLabel;
    kicker.appendChild(badge);
  }

  if (statusLabel) {
    const pill = document.createElement("span");
    pill.className = "enrich-pill";
    pill.dataset.status = item.enrich_status === "pending" ? "pending" : "failed";
    pill.textContent = statusLabel;
    kicker.appendChild(pill);
  }

  const headline = document.createElement("p");
  headline.className = "editorial-poster-headline";
  headline.textContent = displayTitle(item);

  const foot = document.createElement("span");
  foot.className = "editorial-poster-foot";
  foot.textContent = footnote || safeHostFromUrl(item.url) || "";

  poster.appendChild(kicker);
  poster.appendChild(headline);
  poster.appendChild(foot);
  return poster;
}

function renderLinkCard(item) {
  const card = document.createElement("article");
  card.className = "drop-card";
  card.dataset.kind = "link";
  card.dataset.id = item.id;

  const platformLabel = PLATFORM_LABELS[item.platform] || "网页链接";
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "card-primary-trigger";
  trigger.setAttribute("aria-label", `在浏览器打开 ${displayTitle(item)}`);
  trigger.addEventListener("click", () => handleOpenExternal(item));

  const frame = document.createElement("div");
  frame.className = "card-cover-frame";

  const showCoverImage = Boolean(item.cover_path);
  if (showCoverImage) {
    const img = document.createElement("img");
    img.className = "card-cover-img";
    img.loading = "lazy";
    img.src = coverUrlFor(item);
    img.alt = displayTitle(item);
    img.addEventListener("error", () => {
      frame.innerHTML = "";
      frame.appendChild(
        createEditorialPoster(item, {
          badgeLabel: platformLabel,
          statusLabel: "封面暂不可用",
          footnote: safeHostFromUrl(item.url),
        }),
      );
    });
    frame.appendChild(img);

    const overlayTop = document.createElement("div");
    overlayTop.className = "poster-overlay-top";
    const badge = document.createElement("span");
    badge.className = "platform-badge platform-badge--on-cover";
    badge.dataset.platform = item.platform || "web";
    badge.textContent = platformLabel;
    overlayTop.appendChild(badge);
    frame.appendChild(overlayTop);
  } else {
    const statusLabel =
      item.enrich_status === "pending"
        ? "正在抓取封面…"
        : item.enrich_status === "failed"
          ? "未抓到封面"
          : "";
    frame.appendChild(
      createEditorialPoster(item, {
        badgeLabel: platformLabel,
        statusLabel,
        footnote: safeHostFromUrl(item.url),
      }),
    );
  }

  trigger.appendChild(frame);
  card.appendChild(trigger);

  const body = document.createElement("div");
  body.className = "card-body";

  const kickerRow = document.createElement("div");
  kickerRow.className = "card-kicker-row";
  const badgeInline = document.createElement("span");
  badgeInline.className = "platform-badge";
  badgeInline.dataset.platform = item.platform || "web";
  badgeInline.textContent = platformLabel;
  kickerRow.appendChild(badgeInline);

  if (item.enrich_status === "pending" || item.enrich_status === "failed") {
    const st = document.createElement("span");
    st.className = "enrich-pill";
    st.dataset.status = item.enrich_status;
    st.textContent = item.enrich_status === "pending" ? "抓取中…" : "抓取失败";
    if (item.enrich_error) st.title = item.enrich_error;
    kickerRow.appendChild(st);
  }
  body.appendChild(kickerRow);

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = displayTitle(item);
  body.appendChild(title);

  if (item.summary) {
    const summary = document.createElement("p");
    summary.className = "card-summary";
    summary.textContent = item.summary;
    body.appendChild(summary);
  }

  const meta = document.createElement("div");
  meta.className = "card-meta-row tabular";
  const parts = [];
  if (item.author) parts.push(item.author);
  const host = safeHostFromUrl(item.url);
  if (!item.author && host) parts.push(host);
  const timeText = formatTime(item.created_at);
  if (timeText) parts.push(timeText);
  meta.textContent = parts.join(" · ");
  body.appendChild(meta);

  card.appendChild(body);

  const footer = document.createElement("div");
  footer.className = "card-footer";
  footer.appendChild(
    makeButton("复制链接", "pill-btn pill-btn--sm", async () => {
      const ok = await copyTextToClipboard(item.url || item.text_content);
      showToast(ok ? "已复制原链接" : "复制失败");
    }),
  );
  footer.appendChild(
    makeButton("重抓封面", "pill-btn pill-btn--sm", () => handleRetryEnrich(item)),
  );
  footer.appendChild(
    makeButton("补选封面图", "pill-btn pill-btn--sm", () => {
      state.pendingCoverItemId = item.id;
      els.coverFileInput.value = "";
      els.coverFileInput.click();
    }),
  );
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  footer.appendChild(spacer);
  footer.appendChild(
    makeButton("删除", "pill-btn pill-btn--sm pill-btn--danger-ghost", () =>
      openDeleteDialog(item),
    ),
  );
  card.appendChild(footer);

  return card;
}

function renderVideoCard(item) {
  const card = document.createElement("article");
  card.className = "drop-card";
  card.dataset.kind = "video";
  card.dataset.id = item.id;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "card-primary-trigger";
  trigger.setAttribute("aria-label", `播放视频 ${displayTitle(item)}`);
  trigger.addEventListener("click", () => openVideoDialog(item));

  const frame = document.createElement("div");
  frame.className = "card-cover-frame";

  if (item.cover_path) {
    const img = document.createElement("img");
    img.className = "card-cover-img";
    img.loading = "lazy";
    img.src = coverUrlFor(item);
    img.alt = displayTitle(item);
    img.addEventListener("error", () => {
      frame.innerHTML = "";
      frame.appendChild(
        createEditorialPoster(item, {
          badgeLabel: "纯视频",
          footnote: formatBytes(item.file_size),
        }),
      );
      frame.appendChild(createPlayGlyph());
    });
    frame.appendChild(img);
  } else {
    frame.appendChild(
      createEditorialPoster(item, {
        badgeLabel: "纯视频",
        statusLabel: item.enrich_status === "pending" ? "提取首帧中…" : "",
        footnote: formatBytes(item.file_size),
      }),
    );
  }

  frame.appendChild(createPlayGlyph());

  const bottomBadges = document.createElement("div");
  bottomBadges.className = "poster-overlay-bottom tabular";
  const dur = formatDuration(item.duration_sec);
  if (dur) {
    const durBadge = document.createElement("span");
    durBadge.className = "media-corner-badge";
    durBadge.textContent = dur;
    bottomBadges.appendChild(durBadge);
  }
  if (item.file_size > 0) {
    const sizeBadge = document.createElement("span");
    sizeBadge.className = "media-corner-badge";
    sizeBadge.textContent = formatBytes(item.file_size);
    bottomBadges.appendChild(sizeBadge);
  }
  frame.appendChild(bottomBadges);

  trigger.appendChild(frame);
  card.appendChild(trigger);

  const body = document.createElement("div");
  body.className = "card-body";

  const kickerRow = document.createElement("div");
  kickerRow.className = "card-kicker-row";
  const tag = document.createElement("span");
  tag.className = "meta-tag";
  tag.textContent = "纯视频";
  kickerRow.appendChild(tag);
  if (item.width > 0 && item.height > 0) {
    const resSpan = document.createElement("span");
    resSpan.className = "card-meta-row tabular";
    resSpan.textContent = `${item.width}×${item.height}`;
    kickerRow.appendChild(resSpan);
  }
  body.appendChild(kickerRow);

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = displayTitle(item);
  body.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "card-meta-row tabular";
  const parts = [];
  if (item.file_size > 0) parts.push(formatBytes(item.file_size));
  const timeText = formatTime(item.created_at);
  if (timeText) parts.push(timeText);
  meta.textContent = parts.join(" · ");
  body.appendChild(meta);

  card.appendChild(body);

  const footer = document.createElement("div");
  footer.className = "card-footer";
  footer.appendChild(
    makeButton("系统播放", "pill-btn pill-btn--sm", () => handleOpenExternal(item)),
  );
  footer.appendChild(
    makeButton("在文件夹显示", "pill-btn pill-btn--sm", () => handleOpenFolder(item)),
  );
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  footer.appendChild(spacer);
  footer.appendChild(
    makeButton("删除", "pill-btn pill-btn--sm pill-btn--danger-ghost", () =>
      openDeleteDialog(item),
    ),
  );
  card.appendChild(footer);

  return card;
}

function createPlayGlyph() {
  const wrap = document.createElement("span");
  wrap.className = "play-glyph";
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
  return wrap;
}

function renderImageCard(item) {
  const card = document.createElement("article");
  card.className = "drop-card";
  card.dataset.kind = "image";
  card.dataset.id = item.id;

  const heic = isHeicImage(item);
  const canRenderDirectly = !heic || Boolean(item.preview_path);

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "card-primary-trigger";
  trigger.setAttribute("aria-label", `查看大图 ${displayTitle(item)}`);
  trigger.addEventListener("click", () => openImageDialog(item));

  const frame = document.createElement("div");
  frame.className = "card-cover-frame card-cover-frame--image";

  if (canRenderDirectly) {
    const img = document.createElement("img");
    img.className = "card-cover-img";
    img.loading = "lazy";
    img.src = mediaUrlFor(item, { preview: heic && Boolean(item.preview_path) });
    img.alt = displayTitle(item);
    img.addEventListener("error", () => {
      frame.innerHTML = "";
      frame.appendChild(
        createEditorialPoster(item, {
          badgeLabel: heic ? "HEIC 原图" : "原图",
          statusLabel: "点击看大图或系统查看",
          footnote: formatBytes(item.file_size),
        }),
      );
    });
    frame.appendChild(img);
  } else {
    frame.appendChild(
      createEditorialPoster(item, {
        badgeLabel: "HEIC 原图",
        statusLabel: item.enrich_status === "pending" ? "生成预览中…" : "点击系统看图",
        footnote: formatBytes(item.file_size),
      }),
    );
  }

  trigger.appendChild(frame);
  card.appendChild(trigger);

  const body = document.createElement("div");
  body.className = "card-body";

  const kickerRow = document.createElement("div");
  kickerRow.className = "card-kicker-row";
  const tag = document.createElement("span");
  tag.className = "meta-tag";
  tag.textContent = heic ? "HEIC 原图" : "原图";
  kickerRow.appendChild(tag);
  if (item.width > 0 && item.height > 0) {
    const resSpan = document.createElement("span");
    resSpan.className = "card-meta-row tabular";
    resSpan.textContent = `${item.width}×${item.height}`;
    kickerRow.appendChild(resSpan);
  }
  body.appendChild(kickerRow);

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = displayTitle(item);
  body.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "card-meta-row tabular";
  const parts = [];
  if (item.file_size > 0) parts.push(formatBytes(item.file_size));
  const timeText = formatTime(item.created_at);
  if (timeText) parts.push(timeText);
  meta.textContent = parts.join(" · ");
  body.appendChild(meta);

  card.appendChild(body);

  const footer = document.createElement("div");
  footer.className = "card-footer";
  footer.appendChild(
    makeButton("复制图片", "pill-btn pill-btn--sm", () => handleCopyImage(item)),
  );
  footer.appendChild(
    makeButton("在文件夹显示", "pill-btn pill-btn--sm", () => handleOpenFolder(item)),
  );
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  footer.appendChild(spacer);
  footer.appendChild(
    makeButton("删除", "pill-btn pill-btn--sm pill-btn--danger-ghost", () =>
      openDeleteDialog(item),
    ),
  );
  card.appendChild(footer);

  return card;
}

function renderTextCard(item) {
  const card = document.createElement("article");
  card.className = "drop-card";
  card.dataset.kind = "text";
  card.dataset.id = item.id;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "text-note-trigger";
  trigger.setAttribute("aria-label", `查看文本全文 ${displayTitle(item)}`);
  trigger.addEventListener("click", () => openTextDialog(item));

  const kickerRow = document.createElement("div");
  kickerRow.className = "card-kicker-row";
  const tag = document.createElement("span");
  tag.className = "meta-tag";
  tag.textContent = "纯文本";
  kickerRow.appendChild(tag);

  const timeSpan = document.createElement("span");
  timeSpan.className = "card-meta-row tabular";
  timeSpan.textContent = formatTime(item.created_at);
  kickerRow.appendChild(timeSpan);
  trigger.appendChild(kickerRow);

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = displayTitle(item);
  trigger.appendChild(title);

  const noteText = String(item.text_content || "").trim();
  if (noteText && noteText !== title.textContent) {
    const body = document.createElement("p");
    body.className = "text-note-body";
    body.textContent = noteText;
    trigger.appendChild(body);
  }

  card.appendChild(trigger);

  const footer = document.createElement("div");
  footer.className = "card-footer";
  footer.appendChild(
    makeButton("复制全文", "pill-btn pill-btn--sm", async () => {
      const ok = await copyTextToClipboard(item.text_content || item.title);
      showToast(ok ? "已复制文本全文" : "复制失败");
    }),
  );
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  footer.appendChild(spacer);
  footer.appendChild(
    makeButton("删除", "pill-btn pill-btn--sm pill-btn--danger-ghost", () =>
      openDeleteDialog(item),
    ),
  );
  card.appendChild(footer);

  return card;
}

function renderGrid() {
  const visible = state.items.filter(matchesFilter);
  els.itemCountBadge.textContent = `${visible.length} 条`;
  els.cardsGrid.innerHTML = "";

  if (visible.length === 0) {
    els.cardsGrid.hidden = true;
    els.emptyState.hidden = false;
    if (state.q.trim() || state.kind) {
      els.emptyTitle.textContent = "没有匹配的条目";
      els.emptyDesc.textContent = "试试切换分类胶囊或清空搜索关键词。";
    } else {
      els.emptyTitle.textContent = "还没有收到内容";
      els.emptyDesc.textContent =
        "在手机 PWA 发送链接、照片或视频后，电脑将在数秒内自动无损落盘并出现在这里。";
    }
    return;
  }

  els.emptyState.hidden = true;
  els.cardsGrid.hidden = false;

  const frag = document.createDocumentFragment();
  for (const item of visible) {
    if (item.kind === "link") {
      frag.appendChild(renderLinkCard(item));
    } else if (item.kind === "video") {
      frag.appendChild(renderVideoCard(item));
    } else if (item.kind === "image") {
      frag.appendChild(renderImageCard(item));
    } else {
      frag.appendChild(renderTextCard(item));
    }
  }
  els.cardsGrid.appendChild(frag);
}

async function loadItems() {
  const params = new URLSearchParams();
  if (state.kind) params.set("kind", state.kind);
  if (state.q.trim()) params.set("q", state.q.trim());

  const queryStr = params.toString();
  const data = await apiJson(
    queryStr ? `/api/local/items?${queryStr}` : "/api/local/items",
  );
  state.items = Array.isArray(data.items) ? data.items : [];
  sortItemsInPlace(state.items);
  state.syncStatus = data.status || state.syncStatus;
  if (data.dropDir) state.dropDir = data.dropDir;
  updateSyncIndicator();
  renderGrid();
}

function upsertLocalItem(item) {
  if (!item || !item.id) return;
  const idx = state.items.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    state.items[idx] = item;
  } else {
    state.items.unshift(item);
  }
  state.coverVersions.set(item.id, Date.now());
  sortItemsInPlace(state.items);
  renderGrid();
}

function removeLocalItem(id) {
  const before = state.items.length;
  state.items = state.items.filter((x) => x.id !== id);
  if (state.items.length !== before) {
    renderGrid();
  }
}

async function handleOpenExternal(item) {
  try {
    await apiJson(`/api/local/items/${encodeURIComponent(item.id)}/open-external`, {
      method: "POST",
    });
  } catch (err) {
    showToast(err.message || "打开失败");
  }
}

async function handleOpenFolder(item) {
  try {
    await apiJson(`/api/local/items/${encodeURIComponent(item.id)}/open-folder`, {
      method: "POST",
    });
  } catch (err) {
    showToast(err.message || "无法在资源管理器显示");
  }
}

async function handleCopyImage(item) {
  try {
    await apiJson(`/api/local/items/${encodeURIComponent(item.id)}/copy-image`, {
      method: "POST",
    });
    showToast("已复制图片到剪贴板");
  } catch (err) {
    showToast(err.message || "复制图片失败");
  }
}

async function handleRetryEnrich(item) {
  try {
    await apiJson(`/api/local/items/${encodeURIComponent(item.id)}/retry-enrich`, {
      method: "POST",
    });
    showToast("已重新加入抓取队列");
  } catch (err) {
    showToast(err.message || "重抓失败");
  }
}

function openVideoDialog(item) {
  state.activeVideoItem = item;
  els.videoDialogTitle.textContent = displayTitle(item);
  els.videoErrorFallback.hidden = true;
  els.videoPlayer.hidden = false;

  const metaParts = [];
  if (item.duration_sec > 0) metaParts.push(formatDuration(item.duration_sec));
  if (item.width > 0 && item.height > 0) metaParts.push(`${item.width}×${item.height}`);
  if (item.file_size > 0) metaParts.push(formatBytes(item.file_size));
  els.videoMetaInfo.textContent = metaParts.join(" · ");

  els.videoPlayer.src = mediaUrlFor(item);
  els.videoPlayer.load();
  els.videoDialog.showModal();
}

function openImageDialog(item) {
  state.activeImageItem = item;
  els.imageDialogTitle.textContent = displayTitle(item);
  els.imageErrorFallback.hidden = true;
  els.lightboxImage.hidden = false;

  const metaParts = [];
  if (item.width > 0 && item.height > 0) metaParts.push(`${item.width}×${item.height}`);
  if (item.file_size > 0) metaParts.push(formatBytes(item.file_size));
  const timeText = formatTime(item.created_at);
  if (timeText) metaParts.push(timeText);
  els.imageMetaInfo.textContent = metaParts.join(" · ");

  const heic = isHeicImage(item);
  els.lightboxImage.alt = displayTitle(item);
  els.lightboxImage.src = mediaUrlFor(item, {
    preview: heic && Boolean(item.preview_path),
  });
  els.imageDialog.showModal();
}

function openTextDialog(item) {
  state.activeTextItem = item;
  els.textDialogTitle.textContent = displayTitle(item);
  els.textDialogContent.textContent = item.text_content || item.title || "";
  els.textMetaInfo.textContent = formatTime(item.created_at);
  els.textDialog.showModal();
}

function openDeleteDialog(item) {
  state.pendingDeleteItem = item;
  els.deleteItemSummary.textContent = displayTitle(item);
  const hasFile = Boolean(item.local_path);
  els.deleteFileRow.hidden = !hasFile;
  els.deleteFileCheckbox.checked = hasFile;
  els.deleteNoFileHint.hidden = hasFile;
  els.deleteDialog.showModal();
}

function enableClosedByFallback(dialog) {
  if ("closedBy" in HTMLDialogElement.prototype) {
    return;
  }
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener("pointerup", (e) => {
    if (pressedOutside && isOutside(e)) {
      dialog.close();
    }
    pressedOutside = false;
  });
}

function connectSse() {
  if (eventSource) {
    eventSource.close();
  }
  eventSource = new EventSource("/api/local/events");

  eventSource.onopen = () => {
    const wasDisconnected = !state.sseConnected;
    state.sseConnected = true;
    updateSyncIndicator();
    if (wasDisconnected && state.items.length > 0) {
      void loadItems().catch(() => {});
    }
  };

  eventSource.onerror = () => {
    state.sseConnected = false;
    updateSyncIndicator();
  };

  eventSource.addEventListener("item:added", (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      if (payload?.item) upsertLocalItem(payload.item);
    } catch {
      // ignore malformed SSE payload
    }
  });

  eventSource.addEventListener("item:updated", (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      if (payload?.item) {
        upsertLocalItem(payload.item);
        if (state.activeVideoItem?.id === payload.item.id) {
          state.activeVideoItem = payload.item;
        }
        if (state.activeImageItem?.id === payload.item.id) {
          state.activeImageItem = payload.item;
        }
      }
    } catch {
      // ignore malformed SSE payload
    }
  });

  eventSource.addEventListener("item:deleted", (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      if (payload?.id) removeLocalItem(payload.id);
    } catch {
      // ignore malformed SSE payload
    }
  });

  eventSource.addEventListener("sync:status", (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      if (payload?.status) {
        state.syncStatus = payload.status;
        updateSyncIndicator();
      }
    } catch {
      // ignore malformed SSE payload
    }
  });
}

function bindEvents() {
  // Category filter pills
  els.categoryTabs.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".cat-pill");
    if (!btn) return;
    const nextKind = btn.dataset.kind ?? "";
    if (nextKind === state.kind) return;
    state.kind = nextKind;
    for (const pill of els.categoryTabs.querySelectorAll(".cat-pill")) {
      pill.setAttribute("aria-selected", String(pill === btn));
    }
    void loadItems().catch((err) => showToast(err.message));
  });

  // Search box with debounce + `/` shortcut
  els.searchInput.addEventListener("input", () => {
    state.q = els.searchInput.value;
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      void loadItems().catch(() => {});
    }, 180);
  });

  document.addEventListener("keydown", (evt) => {
    if (
      evt.key === "/" &&
      document.activeElement !== els.searchInput &&
      !evt.ctrlKey &&
      !evt.metaKey &&
      !evt.altKey &&
      !document.querySelector("dialog[open]")
    ) {
      evt.preventDefault();
      els.searchInput.focus();
    }
  });

  // Topbar actions
  els.syncNowBtn.addEventListener("click", async () => {
    els.syncNowBtn.disabled = true;
    try {
      const data = await apiJson("/api/local/sync-now", { method: "POST" });
      if (data.status) {
        state.syncStatus = data.status;
        updateSyncIndicator();
      }
      const count = Array.isArray(data?.result?.synced)
        ? data.result.synced.length
        : 0;
      if (data?.result?.reason === "unconfigured") {
        showToast("尚未配置连接信息，请先在设置中填写访问口令");
        void openSettingsDialog();
      } else if (data?.result?.ok === false) {
        showToast(data?.result?.error || "同步失败");
      } else {
        showToast(count > 0 ? `已拉取 ${count} 条新内容` : "云端暂无待拉取内容");
      }
      await loadItems();
    } catch (err) {
      showToast(err.message || "立即同步失败");
    } finally {
      els.syncNowBtn.disabled = false;
    }
  });

  els.openDropDirBtn.addEventListener("click", async () => {
    try {
      await apiJson("/api/local/open-drop-dir", { method: "POST" });
    } catch (err) {
      showToast(err.message || "无法打开桌面文件夹");
    }
  });

  els.pairQrBtn.addEventListener("click", openPairDialog);
  els.settingsBtn.addEventListener("click", () => void openSettingsDialog());
  els.openSettingsFromBannerBtn.addEventListener("click", () =>
    void openSettingsDialog(),
  );

  // Pairing dialog
  enableClosedByFallback(els.pairDialog);
  els.closePairBtn.addEventListener("click", () => els.pairDialog.close());
  els.pairDialog.addEventListener("close", () => {
    stopPairCountdown();
    state.pairData = null;
    els.pairQrContainer.innerHTML = "";
  });
  els.pairModeWebBtn.addEventListener("click", () => {
    if (state.pairMode === "web") return;
    state.pairMode = "web";
    renderPairQr();
  });
  els.pairModeApkBtn.addEventListener("click", () => {
    if (state.pairMode === "apk") return;
    state.pairMode = "apk";
    renderPairQr();
  });
  els.refreshPairBtn.addEventListener("click", () => void fetchAndRenderPairCode());
  els.pairOverlayRefreshBtn.addEventListener("click", () =>
    void fetchAndRenderPairCode(),
  );
  els.pairOpenSettingsBtn.addEventListener("click", () => {
    els.pairDialog.close();
    void openSettingsDialog();
  });

  // Settings dialog
  enableClosedByFallback(els.settingsDialog);
  els.closeSettingsBtn.addEventListener("click", () => els.settingsDialog.close());
  els.cancelSettingsBtn.addEventListener("click", () => els.settingsDialog.close());
  els.settingsToggleTokenBtn.addEventListener("click", () => {
    const isHidden = els.settingsApiTokenInput.type === "password";
    els.settingsApiTokenInput.type = isHidden ? "text" : "password";
    els.settingsToggleTokenBtn.textContent = isHidden ? "隐藏" : "显示";
  });
  els.settingsForm.addEventListener("submit", async (evt) => {
    evt.preventDefault();
    const apiUrl = els.settingsApiUrlInput.value.trim();
    const apiToken = els.settingsApiTokenInput.value.trim();
    const dropDir = els.settingsDropDirInput.value.trim();

    if (!apiUrl) {
      setSettingsAlert("请填写云端服务地址", "warning");
      return;
    }

    els.saveSettingsBtn.disabled = true;
    setSettingsAlert("正在保存配置并测试云端连接…", "info");
    try {
      const payload = { apiUrl, dropDir };
      if (apiToken) {
        payload.apiToken = apiToken;
      }
      const data = await apiJson("/api/local/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (data.settings) {
        state.settings = data.settings;
        if (data.settings.dropDir) {
          state.dropDir = data.settings.dropDir;
        }
      }
      updateSyncIndicator();
      await loadItems();

      if (data.connected) {
        setSettingsAlert("已保存并成功连接云端服务，已触发立即同步", "success");
        els.settingsApiTokenInput.value = "";
        showToast("设置已保存并连接成功");
      } else {
        setSettingsAlert(
          data.error
            ? `配置已保存，但连接测试未通过：${data.error}`
            : "配置已保存，但暂未连接云端",
          "warning",
        );
      }
    } catch (err) {
      setSettingsAlert(err?.message || "保存设置失败", "danger");
    } finally {
      els.saveSettingsBtn.disabled = false;
    }
  });

  // Cover upload input
  els.coverFileInput.addEventListener("change", async () => {
    const file = els.coverFileInput.files?.[0];
    const itemId = state.pendingCoverItemId;
    state.pendingCoverItemId = null;
    if (!file || !itemId) return;

    if (!file.type.startsWith("image/") && !/\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(file.name)) {
      showToast("请选择图片文件作为封面");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast("补选封面图不能超过 10 MB");
      return;
    }

    try {
      const form = new FormData();
      form.append("cover", file, file.name || "cover.jpg");
      const data = await apiJson(
        `/api/local/items/${encodeURIComponent(itemId)}/cover`,
        {
          method: "POST",
          body: form,
        },
      );
      if (data?.item) upsertLocalItem(data.item);
      showToast("已更新自定义封面");
    } catch (err) {
      showToast(err.message || "封面上传失败");
    }
  });

  // Video dialog
  enableClosedByFallback(els.videoDialog);
  els.closeVideoBtn.addEventListener("click", () => els.videoDialog.close());
  els.videoDialog.addEventListener("close", () => {
    els.videoPlayer.pause();
    els.videoPlayer.removeAttribute("src");
    els.videoPlayer.load();
    state.activeVideoItem = null;
  });
  els.videoPlayer.addEventListener("error", () => {
    if (!els.videoPlayer.getAttribute("src")) return;
    els.videoPlayer.hidden = true;
    els.videoErrorFallback.hidden = false;
  });
  els.fallbackSystemPlayBtn.addEventListener("click", () => {
    if (state.activeVideoItem) void handleOpenExternal(state.activeVideoItem);
  });
  els.videoSystemPlayBtn.addEventListener("click", () => {
    if (state.activeVideoItem) void handleOpenExternal(state.activeVideoItem);
  });
  els.videoShowFolderBtn.addEventListener("click", () => {
    if (state.activeVideoItem) void handleOpenFolder(state.activeVideoItem);
  });

  // Image lightbox dialog
  enableClosedByFallback(els.imageDialog);
  els.closeImageBtn.addEventListener("click", () => els.imageDialog.close());
  els.imageDialog.addEventListener("close", () => {
    els.lightboxImage.removeAttribute("src");
    state.activeImageItem = null;
  });
  els.lightboxImage.addEventListener("error", () => {
    if (!els.lightboxImage.getAttribute("src")) return;
    els.lightboxImage.hidden = true;
    els.imageErrorFallback.hidden = false;
  });
  els.fallbackSystemImageBtn.addEventListener("click", () => {
    if (state.activeImageItem) void handleOpenExternal(state.activeImageItem);
  });
  els.imageCopyBtn.addEventListener("click", () => {
    if (state.activeImageItem) void handleCopyImage(state.activeImageItem);
  });
  els.imageShowFolderBtn.addEventListener("click", () => {
    if (state.activeImageItem) void handleOpenFolder(state.activeImageItem);
  });
  els.imageOpenExternalBtn.addEventListener("click", () => {
    if (state.activeImageItem) void handleOpenExternal(state.activeImageItem);
  });

  // Text reader dialog
  enableClosedByFallback(els.textDialog);
  els.closeTextBtn.addEventListener("click", () => els.textDialog.close());
  els.textDialog.addEventListener("close", () => {
    state.activeTextItem = null;
  });
  els.textCopyBtn.addEventListener("click", async () => {
    if (!state.activeTextItem) return;
    const ok = await copyTextToClipboard(
      state.activeTextItem.text_content || state.activeTextItem.title,
    );
    showToast(ok ? "已复制文本全文" : "复制失败");
  });

  // Delete confirm dialog
  enableClosedByFallback(els.deleteDialog);
  els.closeDeleteBtn.addEventListener("click", () => els.deleteDialog.close());
  els.cancelDeleteBtn.addEventListener("click", () => els.deleteDialog.close());
  els.deleteDialog.addEventListener("close", () => {
    state.pendingDeleteItem = null;
  });
  els.confirmDeleteBtn.addEventListener("click", async () => {
    const item = state.pendingDeleteItem;
    if (!item) return;

    els.confirmDeleteBtn.disabled = true;
    const deleteFile = item.local_path && els.deleteFileCheckbox.checked ? "1" : "0";
    try {
      await apiJson(
        `/api/local/items/${encodeURIComponent(item.id)}?deleteFile=${deleteFile}`,
        { method: "DELETE" },
      );
      removeLocalItem(item.id);
      els.deleteDialog.close();
      showToast(deleteFile === "1" ? "已删除记录并将文件移入回收站" : "已从列表移除");
    } catch (err) {
      showToast(err.message || "删除失败");
    } finally {
      els.confirmDeleteBtn.disabled = false;
    }
  });
}

async function init() {
  bindEvents();
  connectSse();
  try {
    await Promise.all([loadSettings(), loadItems()]);
  } catch (err) {
    showToast(err.message || "加载本地列表失败");
  }
}

void init();
