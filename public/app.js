import {
  LIMITS,
  PLATFORM_LABELS,
  claimPairCode,
  deleteItem,
  detectShareInfo,
  fetchHealth,
  fetchRecent,
  formatBytes,
  inferMediaKind,
  uploadDirectItem,
  uploadFileInChunks,
} from "./uploader.js";
import {
  ackInboxItem,
  canInlinePreview,
  fetchInboxQueue,
  getInboxFileBadge,
  getInboxKindBadge,
  getUnreadCount,
  isSafeHttpUrl,
  requestDownloadTicket,
  resolveApiPath,
} from "./inbox.js";

const STORAGE_TOKEN_KEY = "desktop_drop_api_token";
const STORAGE_THEME_KEY = "dd-mobile-color-scheme";
const THEME_COLOR_LIGHT = "#F9F7F4";
const THEME_COLOR_DARK = "#161513";
const SHARE_DB_NAME = "desktop-drop-share-v1";
const SHARE_STORE_NAME = "pending";
const SHARE_LATEST_KEY = "latest";
const MAX_COVER_EDGE_PX = 1600;
const INBOX_POLL_INTERVAL_MS = 15_000;

const state = {
  token: "",
  activeTab: "send",
  isClaimingPair: false,
  selectedFiles: [],
  thumbUrls: new Map(),
  isUploading: false,
  abortController: null,
  pendingResume: null,
  recentItems: [],
  inboxItems: [],
  inboxRenderedSignature: "",
  isRefreshingInbox: false,
  ackingInboxIds: new Set(),
  downloadingInboxIds: new Set(),
  previewLoadingIds: new Set(),
  openPreviews: new Map(),
  inboxPollTimer: null,
  usedBytes: 0,
  quotaBytes: 891289600,
  pendingCount: 0,
  withdrawingIds: new Set(),
};

const els = {
  quotaPill: document.getElementById("quotaPill"),
  quotaDot: document.getElementById("quotaDot"),
  quotaText: document.getElementById("quotaText"),
  settingsBtn: document.getElementById("settingsBtn"),
  authBanner: document.getElementById("authBanner"),
  openSettingsFromBannerBtn: document.getElementById("openSettingsFromBannerBtn"),
  pwaUpdateBanner: document.getElementById("pwaUpdateBanner"),
  pwaUpdateTitle: document.getElementById("pwaUpdateTitle"),
  pwaUpdateDesc: document.getElementById("pwaUpdateDesc"),
  applyPwaUpdateBtn: document.getElementById("applyPwaUpdateBtn"),

  tabSendBtn: document.getElementById("tabSendBtn"),
  tabInboxBtn: document.getElementById("tabInboxBtn"),
  inboxUnreadBadge: document.getElementById("inboxUnreadBadge"),
  sendTabPanel: document.getElementById("sendTabPanel"),
  inboxTabPanel: document.getElementById("inboxTabPanel"),

  platformBadge: document.getElementById("platformBadge"),
  detectedUrl: document.getElementById("detectedUrl"),
  clearTextBtn: document.getElementById("clearTextBtn"),
  pasteBtn: document.getElementById("pasteBtn"),
  shareText: document.getElementById("shareText"),

  mediaInput: document.getElementById("mediaInput"),
  pickMediaBtn: document.getElementById("pickMediaBtn"),
  selectedList: document.getElementById("selectedList"),
  coverOption: document.getElementById("coverOption"),
  useAsCoverCheckbox: document.getElementById("useAsCoverCheckbox"),

  composerAlert: document.getElementById("composerAlert"),
  progressPanel: document.getElementById("progressPanel"),
  progressLabel: document.getElementById("progressLabel"),
  progressPercent: document.getElementById("progressPercent"),
  progressBarFill: document.getElementById("progressBarFill"),
  cancelUploadBtn: document.getElementById("cancelUploadBtn"),
  resumeUploadBtn: document.getElementById("resumeUploadBtn"),
  discardRetryBtn: document.getElementById("discardRetryBtn"),
  sendBtn: document.getElementById("sendBtn"),

  recentCount: document.getElementById("recentCount"),
  refreshRecentBtn: document.getElementById("refreshRecentBtn"),
  recentList: document.getElementById("recentList"),

  inboxCount: document.getElementById("inboxCount"),
  refreshInboxBtn: document.getElementById("refreshInboxBtn"),
  inboxAlert: document.getElementById("inboxAlert"),
  inboxList: document.getElementById("inboxList"),

  settingsDialog: document.getElementById("settingsDialog"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  pairedSection: document.getElementById("pairedSection"),
  copyCurrentTokenBtn: document.getElementById("copyCurrentTokenBtn"),
  manualTokenDetails: document.getElementById("manualTokenDetails"),
  tokenInput: document.getElementById("tokenInput"),
  toggleTokenVisBtn: document.getElementById("toggleTokenVisBtn"),
  saveAndTestTokenBtn: document.getElementById("saveAndTestTokenBtn"),
  clearTokenBtn: document.getElementById("clearTokenBtn"),
  tokenTestStatus: document.getElementById("tokenTestStatus"),
  shortcutApiUrl: document.getElementById("shortcutApiUrl"),
  copyApiUrlBtn: document.getElementById("copyApiUrlBtn"),
  copyAuthHeaderBtn: document.getElementById("copyAuthHeaderBtn"),
  nativeServerSection: document.getElementById("nativeServerSection"),
  switchServerBtn: document.getElementById("switchServerBtn"),
  themeModeGroup: document.getElementById("themeModeGroup"),
  themeSystemLabel: document.getElementById("themeSystemLabel"),
  themeColorLightMeta: document.getElementById("themeColorLightMeta"),
  themeColorDarkMeta: document.getElementById("themeColorDarkMeta"),
  appVersionBadge: document.getElementById("appVersionBadge"),
  appUpdateHint: document.getElementById("appUpdateHint"),
  checkUpdateBtn: document.getElementById("checkUpdateBtn"),
  toast: document.getElementById("toast"),
};

let toastTimer = null;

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

function setComposerAlert(message = "", tone = "info") {
  if (!message) {
    els.composerAlert.hidden = true;
    els.composerAlert.textContent = "";
    return;
  }
  els.composerAlert.dataset.tone = tone;
  els.composerAlert.textContent = message;
  els.composerAlert.hidden = false;
}

function setTokenTestStatus(message = "", tone = "info") {
  if (!message) {
    els.tokenTestStatus.hidden = true;
    els.tokenTestStatus.textContent = "";
    return;
  }
  els.tokenTestStatus.dataset.tone = tone;
  els.tokenTestStatus.textContent = message;
  els.tokenTestStatus.hidden = false;
}

function readStoredToken() {
  try {
    return (localStorage.getItem(STORAGE_TOKEN_KEY) || "").trim();
  } catch {
    return "";
  }
}

function writeStoredToken(token) {
  try {
    if (token) {
      localStorage.setItem(STORAGE_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

const darkMediaQuery =
  typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

function readStoredTheme() {
  try {
    const val = localStorage.getItem(STORAGE_THEME_KEY);
    return val === "light" || val === "dark" ? val : "system";
  } catch {
    return "system";
  }
}

function syncThemeControls(mode = readStoredTheme()) {
  const sysIsDark = Boolean(darkMediaQuery?.matches);
  if (els.themeSystemLabel) {
    els.themeSystemLabel.textContent = sysIsDark ? "跟随系统（深色）" : "跟随系统（浅色）";
  }
  if (els.themeModeGroup) {
    for (const btn of els.themeModeGroup.querySelectorAll(".theme-segmented-btn[data-theme-mode]")) {
      btn.setAttribute("aria-checked", String(btn.dataset.themeMode === mode));
    }
  }
}

function syncThemeColorMeta(mode) {
  const lightMeta = els.themeColorLightMeta;
  const darkMeta = els.themeColorDarkMeta;
  if (mode === "dark") {
    if (lightMeta) lightMeta.content = THEME_COLOR_DARK;
    if (darkMeta) darkMeta.content = THEME_COLOR_DARK;
  } else if (mode === "light") {
    if (lightMeta) lightMeta.content = THEME_COLOR_LIGHT;
    if (darkMeta) darkMeta.content = THEME_COLOR_LIGHT;
  } else {
    if (lightMeta) lightMeta.content = THEME_COLOR_LIGHT;
    if (darkMeta) darkMeta.content = THEME_COLOR_DARK;
  }
}

function applyThemeMode(mode, { persist = true, announce = false } = {}) {
  const safeMode = mode === "light" || mode === "dark" ? mode : "system";
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');

  document.documentElement.classList.add("theme-switching");
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.documentElement.classList.remove("theme-switching");
    });
  });

  if (persist) {
    try {
      if (safeMode === "system") {
        localStorage.removeItem(STORAGE_THEME_KEY);
      } else {
        localStorage.setItem(STORAGE_THEME_KEY, safeMode);
      }
    } catch {
      // Ignore storage restrictions
    }
  }

  if (colorSchemeMeta) {
    colorSchemeMeta.content = safeMode === "system" ? "light dark" : safeMode;
  }
  syncThemeColorMeta(safeMode);
  syncThemeControls(safeMode);

  const resolvedTheme =
    safeMode === "system" ? (darkMediaQuery?.matches ? "dark" : "light") : safeMode;
  if (typeof window.DesktopDropNative?.setThemeMode === "function") {
    try {
      window.DesktopDropNative.setThemeMode(resolvedTheme);
    } catch {
      // Ignore native bridge theme sync errors
    }
  }

  if (announce) {
    const label =
      safeMode === "dark"
        ? "已切换至暖炭黑夜模式"
        : safeMode === "light"
          ? "已切换至暖白日间模式"
          : `已恢复跟随系统（当前${darkMediaQuery?.matches ? "深色" : "浅色"}）`;
    showToast(label);
  }
}

function updateQuotaPill({ usedBytes, quotaBytes, errorState } = {}) {
  if (!state.token) {
    els.quotaDot.dataset.state = "idle";
    els.quotaText.textContent = "未配置";
    return;
  }
  if (errorState) {
    els.quotaDot.dataset.state = "error";
    els.quotaText.textContent = errorState;
    return;
  }

  const used = Number(usedBytes ?? state.usedBytes ?? 0);
  const quota = Number(quotaBytes ?? state.quotaBytes ?? 891289600);
  const ratio = quota > 0 ? used / quota : 0;
  els.quotaDot.dataset.state =
    ratio >= 0.95 ? "full" : ratio >= 0.8 ? "warn" : "ok";
  els.quotaText.textContent = `${formatBytes(used, { compact: true })} / ${formatBytes(quota, { compact: true })}`;
}

function hasOversizedSelectedFile() {
  return state.selectedFiles.some(
    (file) => !file || file.size <= 0 || file.size > LIMITS.MAX_VIDEO_BYTES,
  );
}

function isLinkWithSingleImage() {
  const share = detectShareInfo(els.shareText.value);
  if (share.kind !== "link" || state.selectedFiles.length !== 1) {
    return false;
  }
  const file = state.selectedFiles[0];
  if (!file || file.isVirtualNativeFile) {
    return false;
  }
  return inferMediaKind(file) === "image";
}

function syncComposerUi() {
  const rawText = els.shareText.value;
  const trimmed = rawText.trim();
  const share = detectShareInfo(rawText);

  els.clearTextBtn.hidden = rawText.length === 0 || state.isUploading;

  if (!trimmed) {
    els.platformBadge.dataset.platform = "idle";
    els.platformBadge.textContent = "准备就绪";
    els.detectedUrl.hidden = true;
    els.detectedUrl.textContent = "";
  } else if (share.kind === "link") {
    els.platformBadge.dataset.platform = share.platform;
    els.platformBadge.textContent = share.platformLabel;
    els.detectedUrl.textContent = share.url;
    els.detectedUrl.hidden = false;
  } else {
    els.platformBadge.dataset.platform = "text";
    els.platformBadge.textContent = "纯文本";
    els.detectedUrl.hidden = true;
    els.detectedUrl.textContent = "";
  }

  const showCoverOption = isLinkWithSingleImage();
  els.coverOption.hidden = !showCoverOption;

  const oversized = hasOversizedSelectedFile();
  if (oversized) {
    setComposerAlert(
      "存在超过 250 MB 上限的文件，请移除后再发送（仅支持 ≤ 250 MB 视频）。",
      "danger",
    );
  } else if (
    els.composerAlert.dataset.tone === "danger" &&
    els.composerAlert.textContent.includes("250 MB")
  ) {
    setComposerAlert("");
  }

  const hasContent = trimmed.length > 0 || state.selectedFiles.length > 0;
  els.sendBtn.disabled = state.isUploading || !hasContent || oversized;

  if (state.isUploading) {
    els.sendBtn.textContent = "正在发送…";
  } else if (showCoverOption && els.useAsCoverCheckbox.checked) {
    els.sendBtn.textContent = "发送链接与封面截图";
  } else if (state.selectedFiles.length === 1 && !trimmed) {
    const f = state.selectedFiles[0];
    const kind = inferMediaKind(f);
    const kindLabel = kind === "video" ? "视频" : kind === "image" ? "原图" : "文件";
    els.sendBtn.textContent = `发送${kindLabel} (${formatBytes(f.size)})`;
  } else if (state.selectedFiles.length > 1) {
    els.sendBtn.textContent = trimmed
      ? `发送文本与 ${state.selectedFiles.length} 个文件`
      : `依次发送 ${state.selectedFiles.length} 个文件`;
  } else if (share.kind === "link") {
    els.sendBtn.textContent = `发送${share.platformLabel}链接`;
  } else {
    els.sendBtn.textContent = "发送到桌面";
  }
}

function clearThumbUrls() {
  for (const url of state.thumbUrls.values()) {
    URL.revokeObjectURL(url);
  }
  state.thumbUrls.clear();
}

function renderSelectedFiles() {
  els.selectedList.innerHTML = "";
  if (state.selectedFiles.length === 0) {
    els.selectedList.hidden = true;
    syncComposerUi();
    return;
  }

  els.selectedList.hidden = false;
  state.selectedFiles.forEach((file, index) => {
    const kind = inferMediaKind(file);
    const isOversized = file.size > LIMITS.MAX_VIDEO_BYTES || file.size <= 0;
    const isChunked = file.size > LIMITS.MAX_DIRECT_BYTES;

    const row = document.createElement("div");
    row.className = isOversized ? "file-chip file-chip--oversized" : "file-chip";

    const main = document.createElement("div");
    main.className = "file-chip-main";

    if (kind === "image" && !file.isVirtualNativeFile) {
      let thumbUrl = state.thumbUrls.get(file);
      if (!thumbUrl) {
        thumbUrl = URL.createObjectURL(file);
        state.thumbUrls.set(file, thumbUrl);
      }
      const img = document.createElement("img");
      img.className = "file-thumb";
      img.src = thumbUrl;
      img.alt = file.name || "已选图片";
      main.appendChild(img);
    } else {
      const extMatch = (file.name || "").match(/\.([a-z0-9]+)$/i);
      const badge = document.createElement("span");
      badge.className = "file-kind-thumb";
      badge.textContent = (
        extMatch ? extMatch[1] : kind === "image" ? "IMG" : kind === "video" ? "MP4" : "FILE"
      )
        .toUpperCase()
        .slice(0, 4);
      main.appendChild(badge);
    }

    const meta = document.createElement("div");
    meta.className = "file-meta";

    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.textContent =
      file.name || (kind === "video" ? "相册视频" : kind === "image" ? "相册图片" : "待传文件");

    const sizeEl = document.createElement("span");
    sizeEl.className = "file-size tabular";
    if (file.size <= 0) {
      sizeEl.textContent = "空文件 · 无法上传";
    } else if (file.size > LIMITS.MAX_VIDEO_BYTES) {
      sizeEl.textContent = `${formatBytes(file.size)} · 超出 250 MB 上限`;
    } else if (isChunked) {
      const chunks = Math.ceil(file.size / LIMITS.CHUNK_SIZE);
      sizeEl.textContent = `${formatBytes(file.size)} · 将分 ${chunks} 片安全上传`;
    } else {
      const directLabel =
        kind === "video" ? "小视频直传" : kind === "image" ? "原图直传" : "文件直传";
      sizeEl.textContent = `${formatBytes(file.size)} · ${directLabel}`;
    }

    meta.appendChild(nameEl);
    meta.appendChild(sizeEl);
    main.appendChild(meta);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "file-remove-btn";
    removeBtn.disabled = state.isUploading;
    removeBtn.setAttribute("aria-label", `移除 ${nameEl.textContent}`);
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      const removed = state.selectedFiles.splice(index, 1)[0];
      if (removed && state.thumbUrls.has(removed)) {
        URL.revokeObjectURL(state.thumbUrls.get(removed));
        state.thumbUrls.delete(removed);
      }
      renderSelectedFiles();
    });

    row.appendChild(main);
    row.appendChild(removeBtn);
    els.selectedList.appendChild(row);
  });

  syncComposerUi();
}

function showProgressPanel({ label, percent = 0, stateTone = "active", showResume = false }) {
  els.progressPanel.hidden = false;
  els.progressPanel.dataset.state = stateTone;
  els.progressLabel.textContent = label;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  els.progressPercent.textContent = `${clamped}%`;
  els.progressBarFill.style.transform = `scaleX(${clamped / 100})`;
  els.cancelUploadBtn.hidden = stateTone !== "active";
  els.resumeUploadBtn.hidden = !showResume;
  els.discardRetryBtn.hidden = !showResume;
}

function hideProgressPanel() {
  els.progressPanel.hidden = true;
  els.progressPanel.dataset.state = "idle";
  els.progressBarFill.style.transform = "scaleX(0)";
}

/**
 * Compresses an oversized image (> 5 MiB) via Canvas only when used as a link cover thumbnail.
 * Standalone images always keep their original lossless file untouched.
 */
async function maybeCompressLinkCover(file) {
  if (file?.isVirtualNativeFile) {
    throw new Error("超大文件不支持作为链接封面，请取消勾选封面选项后发送");
  }
  if (file.size <= LIMITS.MAX_COVER_BYTES) {
    return file;
  }

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码封面截图"));
      el.src = bitmapUrl;
    });

    const scale = Math.min(
      1,
      MAX_COVER_EDGE_PX / Math.max(img.naturalWidth || 1, img.naturalHeight || 1),
    );
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 不可用");
    }
    ctx.drawImage(img, 0, 0, width, height);

    const compressedBlob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (!compressedBlob || compressedBlob.size > LIMITS.MAX_COVER_BYTES) {
      throw new Error(
        "封面图超过 5 MB 限制，请取消勾选「作为此链接封面截图」后按原图发送",
      );
    }

    const safeName = (file.name || "cover").replace(/\.[^.]+$/, "") + ".jpg";
    return new File([compressedBlob], safeName, { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function formatRelativeTime(ms) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ms || 0)) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const date = new Date(Number(ms));
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (date.toDateString() === now.toDateString()) {
    return `今天 ${hh}:${mm}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

function kindLabel(item) {
  if (item.kind === "link") {
    return PLATFORM_LABELS[item.platform] || "网页链接";
  }
  if (item.kind === "video") return "纯视频";
  if (item.kind === "image") return "原图";
  if (item.kind === "file") return "文件";
  return "文本";
}

function statusText(status) {
  if (status === "synced") return "已落电脑 ✓";
  if (status === "uploading") return "上传中";
  return "待电脑拉取";
}

function renderRecentList() {
  els.recentList.innerHTML = "";
  els.recentCount.textContent = String(state.recentItems.length);

  if (!state.token) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "配置访问口令后即可查看云端同步状态";
    els.recentList.appendChild(empty);
    return;
  }

  if (state.recentItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "还没有近期发送记录，贴上链接或选一张照片试试";
    els.recentList.appendChild(empty);
    return;
  }

  for (const item of state.recentItems) {
    const card = document.createElement("article");
    card.className = "recent-card";

    const top = document.createElement("div");
    top.className = "recent-card-top";

    const title = document.createElement("h3");
    title.className = "recent-card-title";
    title.textContent =
      item.title || item.filename || item.url || item.textContent || "未命名条目";

    const status = document.createElement("span");
    status.className = "status-pill";
    status.dataset.status = item.status || "pending";
    status.textContent = statusText(item.status);

    top.appendChild(title);
    top.appendChild(status);
    card.appendChild(top);

    const bottom = document.createElement("div");
    bottom.className = "recent-card-bottom";

    const meta = document.createElement("div");
    meta.className = "recent-meta tabular";

    const typeTag = document.createElement("span");
    typeTag.className = "meta-tag";
    typeTag.textContent = kindLabel(item);
    meta.appendChild(typeTag);

    if (item.hasCoverChunk) {
      const coverTag = document.createElement("span");
      coverTag.className = "meta-tag";
      coverTag.textContent = "含截图封面";
      meta.appendChild(coverTag);
    }

    if (item.totalBytes > 0) {
      const sizeSpan = document.createElement("span");
      sizeSpan.textContent = formatBytes(item.totalBytes);
      meta.appendChild(sizeSpan);
    }

    const timeSpan = document.createElement("span");
    timeSpan.textContent = formatRelativeTime(item.createdAt);
    meta.appendChild(timeSpan);

    bottom.appendChild(meta);

    if (item.status === "pending" || item.status === "uploading") {
      const withdrawBtn = document.createElement("button");
      withdrawBtn.type = "button";
      withdrawBtn.className = "danger-ghost-btn";
      withdrawBtn.disabled = state.withdrawingIds.has(item.id);
      withdrawBtn.textContent = state.withdrawingIds.has(item.id)
        ? "撤回中…"
        : "撤回释放空间";
      withdrawBtn.addEventListener("click", () => handleWithdrawItem(item));
      bottom.appendChild(withdrawBtn);
    }

    card.appendChild(bottom);
    els.recentList.appendChild(card);
  }
}

async function refreshRecentAndQuota({ silent = true } = {}) {
  els.authBanner.hidden = Boolean(state.token) || state.isClaimingPair;
  if (!state.token) {
    state.recentItems = [];
    updateQuotaPill();
    renderRecentList();
    return;
  }

  els.refreshRecentBtn.disabled = true;
  try {
    const data = await fetchRecent({ token: state.token });
    state.recentItems = Array.isArray(data.items) ? data.items : [];
    state.usedBytes = Number(data.usedBytes ?? 0);
    state.quotaBytes = Number(data.quotaBytes ?? 891289600);
    state.pendingCount = Number(data.pendingCount ?? 0);
    updateQuotaPill(data);
    renderRecentList();
    if (!silent) {
      showToast("已刷新云端状态");
    }
  } catch (err) {
    updateQuotaPill({ errorState: err.status === 401 ? "口令无效" : "连接异常" });
    if (!silent) {
      setComposerAlert(err.message || "刷新失败", "danger");
    }
  } finally {
    els.refreshRecentBtn.disabled = false;
  }
}

async function handleWithdrawItem(item) {
  if (!state.token || state.withdrawingIds.has(item.id)) return;
  state.withdrawingIds.add(item.id);
  renderRecentList();
  try {
    await deleteItem(item.id, { token: state.token });
    const freed = item.totalBytes > 0 ? `，已释放 ${formatBytes(item.totalBytes)}` : "";
    showToast(`已撤回${freed}`);
    await refreshRecentAndQuota({ silent: true });
  } catch (err) {
    setComposerAlert(err.message || "撤回失败", "danger");
  } finally {
    state.withdrawingIds.delete(item.id);
    renderRecentList();
  }
}

async function sendAllItems() {
  if (state.isUploading) return;
  if (!state.token) {
    openSettingsDialog();
    setTokenTestStatus("请先填入 DROP_API_TOKEN 并测试连接", "warning");
    return;
  }
  if (hasOversizedSelectedFile()) {
    syncComposerUi();
    return;
  }

  const rawText = els.shareText.value.trim();
  const files = state.selectedFiles.slice();
  if (!rawText && files.length === 0) {
    return;
  }

  setComposerAlert("");
  state.pendingResume = null;
  state.isUploading = true;
  state.abortController = new AbortController();
  const { signal } = state.abortController;
  syncComposerUi();
  renderSelectedFiles();

  try {
    const coverMode = isLinkWithSingleImage() && els.useAsCoverCheckbox.checked;

    if (coverMode) {
      showProgressPanel({ label: "正在上传链接与封面截图…", percent: 30, stateTone: "active" });
      const coverFile = await maybeCompressLinkCover(files[0]);
      await uploadDirectItem({
        text: rawText,
        cover: coverFile,
        token: state.token,
        signal,
      });
      els.shareText.value = "";
      state.selectedFiles = [];
      clearThumbUrls();
      renderSelectedFiles();
      hideProgressPanel();
      setComposerAlert("已发送链接与封面截图，等待电脑自动拉取", "success");
      await refreshRecentAndQuota({ silent: true });
      return;
    }

    if (rawText) {
      showProgressPanel({ label: "正在发送文本 / 链接…", percent: 15, stateTone: "active" });
      await uploadDirectItem({
        text: rawText,
        token: state.token,
        signal,
      });
      els.shareText.value = "";
      syncComposerUi();
    }

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const prefix = files.length > 1 ? `[${i + 1}/${files.length}] ` : "";

      if (file.size > LIMITS.MAX_DIRECT_BYTES) {
        await uploadFileInChunks(file, {
          token: state.token,
          signal,
          onProgress({ phase, chunkIndex, totalChunks, uploadedBytes, totalBytes, percent }) {
            const label =
              phase === "init"
                ? `${prefix}初始化分片上传…`
                : phase === "completing"
                  ? `${prefix}正在合并校验分片…`
                  : phase === "complete"
                    ? `${prefix}上传完成`
                    : `${prefix}分片 ${chunkIndex + 1}/${totalChunks} · ${formatBytes(uploadedBytes)} / ${formatBytes(totalBytes)}`;
            showProgressPanel({ label, percent, stateTone: "active" });
          },
        });
      } else {
        const pct = Math.round(((i + 0.5) / Math.max(1, files.length)) * 100);
        showProgressPanel({
          label: `${prefix}正在上传 ${file.name || "文件"} (${formatBytes(file.size)})…`,
          percent: pct,
          stateTone: "active",
        });
        await uploadDirectItem({
          file,
          token: state.token,
          signal,
        });
      }

      const idxInSelected = state.selectedFiles.indexOf(file);
      if (idxInSelected !== -1) {
        state.selectedFiles.splice(idxInSelected, 1);
        if (state.thumbUrls.has(file)) {
          URL.revokeObjectURL(state.thumbUrls.get(file));
          state.thumbUrls.delete(file);
        }
      }
    }

    clearThumbUrls();
    renderSelectedFiles();
    hideProgressPanel();
    setComposerAlert(
      files.length > 1
        ? `已成功发送 ${files.length} 个文件，等待电脑自动拉取`
        : "已成功发送到云端，电脑开机后将自动无损落盘",
      "success",
    );
    await refreshRecentAndQuota({ silent: true });
  } catch (err) {
    if (err && err.name === "AbortError") {
      if (err.resumeState) {
        const targetFile =
          state.selectedFiles.find(
            (f) => f.size === err.resumeState.item?.totalBytes,
          ) || state.selectedFiles[0];
        if (targetFile) {
          state.pendingResume = {
            file: targetFile,
            resumeState: err.resumeState,
          };
          const done = err.resumeState.uploadedIndices.length;
          const total = err.resumeState.totalChunks;
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
          showProgressPanel({
            label: `已暂停（已完成 ${done}/${total} 片）`,
            percent: pct,
            stateTone: "error",
            showResume: true,
          });
        } else {
          hideProgressPanel();
        }
      } else {
        hideProgressPanel();
      }
      setComposerAlert("已取消上传", "warning");
      refreshRecentAndQuota({ silent: true });
    } else if (err && err.resumeState) {
      const targetFile =
        state.selectedFiles.find(
          (f) => f.size === err.resumeState.item?.totalBytes || state.selectedFiles.length === 1,
        ) || state.selectedFiles[0];
      if (targetFile) {
        state.pendingResume = { file: targetFile, resumeState: err.resumeState };
      }
      const done = err.resumeState.uploadedIndices.length;
      const total = err.resumeState.totalChunks;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      showProgressPanel({
        label: `上传中断（已完成 ${done}/${total} 片）：${err.message}`,
        percent: pct,
        stateTone: "error",
        showResume: Boolean(state.pendingResume),
      });
      setComposerAlert(err.message || "分片上传中断，可点击继续续传", "danger");
    } else {
      hideProgressPanel();
      setComposerAlert(err?.message || "发送失败，请重试", "danger");
    }
  } finally {
    state.isUploading = false;
    state.abortController = null;
    syncComposerUi();
    renderSelectedFiles();
  }
}

async function resumePendingUpload() {
  if (state.isUploading || !state.pendingResume || !state.token) return;
  const { file, resumeState } = state.pendingResume;
  setComposerAlert("");
  state.isUploading = true;
  state.abortController = new AbortController();
  const { signal } = state.abortController;
  syncComposerUi();

  try {
    await uploadFileInChunks(file, {
      token: state.token,
      resumeState,
      signal,
      onProgress({ phase, chunkIndex, totalChunks, uploadedBytes, totalBytes, percent }) {
        const label =
          phase === "completing"
            ? "正在合并校验分片…"
            : phase === "complete"
              ? "上传完成"
              : `分片 ${chunkIndex + 1}/${totalChunks} · ${formatBytes(uploadedBytes)} / ${formatBytes(totalBytes)}`;
        showProgressPanel({ label, percent, stateTone: "active" });
      },
    });

    state.pendingResume = null;
    state.selectedFiles = state.selectedFiles.filter((f) => f !== file);
    clearThumbUrls();
    renderSelectedFiles();
    hideProgressPanel();
    setComposerAlert("续传成功，等待电脑自动拉取", "success");
    await refreshRecentAndQuota({ silent: true });
  } catch (err) {
    if (err && err.resumeState) {
      state.pendingResume = { file, resumeState: err.resumeState };
      const done = err.resumeState.uploadedIndices.length;
      const total = err.resumeState.totalChunks;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      showProgressPanel({
        label: `续传再次中断（已完成 ${done}/${total} 片）：${err.message}`,
        percent: pct,
        stateTone: "error",
        showResume: true,
      });
    }
    setComposerAlert(err?.message || "续传失败，请稍后再试", "danger");
  } finally {
    state.isUploading = false;
    state.abortController = null;
    syncComposerUi();
    renderSelectedFiles();
  }
}

function syncSettingsDrawerState() {
  const hasToken = Boolean(state.token);
  els.pairedSection.hidden = !hasToken;
  els.manualTokenDetails.open = !hasToken && !state.isClaimingPair;
  if (els.nativeServerSection) {
    els.nativeServerSection.hidden =
      typeof window.DesktopDropNative?.openServerSetup !== "function";
  }
  if (els.appVersionBadge) {
    let label = "PWA 网页版 · 自动热更新";
    if (typeof window.DesktopDropNative?.getAppVersion === "function") {
      try {
        const info = JSON.parse(window.DesktopDropNative.getAppVersion() || "{}");
        if (info?.versionName) {
          label = `Android v${info.versionName} (build ${info.versionCode ?? "?"})`;
        }
      } catch {
        label = "Android 原生版";
      }
    }
    els.appVersionBadge.textContent = label;
  }
}

function openSettingsDialog() {
  els.tokenInput.value = state.token;
  els.tokenInput.type = "password";
  els.toggleTokenVisBtn.textContent = "显示";
  setTokenTestStatus("");
  applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();
  els.shortcutApiUrl.textContent = `${window.location.origin}/api/items`;
  if (typeof els.settingsDialog.showModal === "function") {
    els.settingsDialog.showModal();
  } else {
    els.settingsDialog.setAttribute("open", "");
  }
}

function closeSettingsDialog() {
  if (typeof els.settingsDialog.close === "function") {
    els.settingsDialog.close();
  } else {
    els.settingsDialog.removeAttribute("open");
  }
}

async function handleSaveAndTestToken() {
  const candidate = els.tokenInput.value.trim();
  if (!candidate) {
    setTokenTestStatus("请输入有效的访问口令", "warning");
    return;
  }

  els.saveAndTestTokenBtn.disabled = true;
  setTokenTestStatus("正在验证云端连接…", "info");
  try {
    const health = await fetchHealth({ token: candidate });
    state.token = candidate;
    writeStoredToken(candidate);
    state.usedBytes = Number(health.usedBytes ?? 0);
    state.quotaBytes = Number(health.quotaBytes ?? 891289600);
    state.pendingCount = Number(health.pendingCount ?? 0);
    updateQuotaPill(health);
    applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();
    setTokenTestStatus(
      `连接成功 · 已用 ${formatBytes(state.usedBytes)} / ${formatBytes(state.quotaBytes)} · 待拉取 ${state.pendingCount} 条`,
      "success",
    );
    await Promise.all([
      refreshRecentAndQuota({ silent: true }),
      refreshInbox({ silent: true, forceRender: true }),
    ]);
    startInboxPolling();
    showToast("口令已保存并连接成功");
  } catch (err) {
    setTokenTestStatus(err?.message || "连接测试失败", "danger");
  } finally {
    els.saveAndTestTokenBtn.disabled = false;
  }
}

async function copyTextSafe(text, okMessage) {
  const value = String(text ?? "");
  if (!value) {
    showToast("暂无可复制内容");
    return;
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      showToast(okMessage);
      return;
    }
  } catch {
    // Fall through to execCommand fallback
  }

  let copied = false;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.fontSize = "16px";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }

  if (copied) {
    showToast(okMessage);
  } else {
    showToast("复制失败，请长按手动选择复制");
  }
}

function setInboxAlert(message = "", tone = "info") {
  if (!message) {
    els.inboxAlert.hidden = true;
    els.inboxAlert.textContent = "";
    return;
  }
  els.inboxAlert.dataset.tone = tone;
  els.inboxAlert.textContent = message;
  els.inboxAlert.hidden = false;
}

function updateInboxUnreadBadge() {
  const unread = state.token ? getUnreadCount(state.inboxItems) : 0;
  els.inboxUnreadBadge.textContent = String(unread);
  els.inboxUnreadBadge.hidden = unread <= 0;
  els.inboxCount.textContent = String(unread);
}

function computeInboxSignature(items) {
  return JSON.stringify({
    hasToken: Boolean(state.token),
    items: (items || []).map((item) => [
      item.id,
      item.kind,
      item.status,
      item.platform,
      item.title,
      item.textContent,
      item.url,
      item.filename,
      item.mimeType,
      item.totalBytes,
      item.totalChunks,
      item.createdAt,
    ]),
  });
}

function renderInboxList({ force = false } = {}) {
  updateInboxUnreadBadge();
  const nextSig = computeInboxSignature(state.inboxItems);
  if (!force && nextSig === state.inboxRenderedSignature) {
    return;
  }
  state.inboxRenderedSignature = nextSig;

  els.inboxList.replaceChildren();

  if (!state.token) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "配置访问口令后即可接收电脑发来的内容";
    els.inboxList.appendChild(empty);
    return;
  }

  if (state.inboxItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "暂无来自电脑的内容，在电脑端点击「发给手机」即可推送到这里";
    els.inboxList.appendChild(empty);
    return;
  }

  for (const item of state.inboxItems) {
    const card = document.createElement("article");
    card.className = "inbox-card";

    const head = document.createElement("div");
    head.className = "inbox-card-head";

    const badges = document.createElement("div");
    badges.className = "inbox-card-badges";

    const kindBadge = document.createElement("span");
    kindBadge.className = "inbox-kind-badge";
    kindBadge.dataset.kind = item.kind || "text";
    kindBadge.textContent = getInboxKindBadge(item);
    badges.appendChild(kindBadge);

    if (item.kind === "image" || item.kind === "video" || item.kind === "file") {
      const extBadge = getInboxFileBadge(item);
      if (extBadge) {
        const extTag = document.createElement("span");
        extTag.className = "meta-tag";
        extTag.textContent = extBadge;
        badges.appendChild(extTag);
      }
      if (item.totalBytes > 0) {
        const sizeTag = document.createElement("span");
        sizeTag.className = "meta-tag tabular";
        sizeTag.textContent = formatBytes(item.totalBytes);
        badges.appendChild(sizeTag);
      }
    }

    const timeEl = document.createElement("span");
    timeEl.className = "inbox-time tabular";
    timeEl.textContent = formatRelativeTime(item.createdAt);

    head.appendChild(badges);
    head.appendChild(timeEl);
    card.appendChild(head);

    if (item.kind === "text") {
      if (item.title && item.textContent && item.title !== item.textContent) {
        const titleEl = document.createElement("h3");
        titleEl.className = "inbox-card-title";
        titleEl.textContent = item.title;
        card.appendChild(titleEl);
      }
      const bodyEl = document.createElement("div");
      bodyEl.className = "inbox-text-body";
      bodyEl.textContent = item.textContent || item.title || "";
      card.appendChild(bodyEl);
    } else if (item.kind === "link") {
      const titleEl = document.createElement("h3");
      titleEl.className = "inbox-card-title";
      titleEl.textContent = item.title || "网页链接";
      card.appendChild(titleEl);

      const urlEl = document.createElement("div");
      urlEl.className = "inbox-link-url";
      urlEl.textContent = item.url || item.textContent || "";
      card.appendChild(urlEl);
    } else {
      const titleEl = document.createElement("h3");
      titleEl.className = "inbox-card-title";
      titleEl.textContent = item.filename || item.title || "未命名文件";
      card.appendChild(titleEl);

      if (item.mimeType || item.textContent) {
        const metaRow = document.createElement("div");
        metaRow.className = "inbox-file-meta";
        if (item.mimeType) {
          const mimeEl = document.createElement("span");
          mimeEl.textContent = item.mimeType;
          metaRow.appendChild(mimeEl);
        }
        if (item.textContent) {
          const noteEl = document.createElement("span");
          noteEl.textContent = item.textContent;
          metaRow.appendChild(noteEl);
        }
        card.appendChild(metaRow);
      }

      const activePreview = state.openPreviews.get(item.id);
      if (activePreview && canInlinePreview(item)) {
        const previewBox = document.createElement("div");
        previewBox.className = "inbox-preview-box";
        if (activePreview.kind === "image") {
          const img = document.createElement("img");
          img.className = "inbox-preview-media inbox-preview-media--img";
          img.src = activePreview.url;
          img.alt = item.filename || item.title || "图片预览";
          img.loading = "lazy";
          previewBox.appendChild(img);
        } else {
          const video = document.createElement("video");
          video.className = "inbox-preview-media";
          video.src = activePreview.url;
          video.controls = true;
          video.playsInline = true;
          video.preload = "metadata";
          previewBox.appendChild(video);
        }
        card.appendChild(previewBox);
      }
    }

    const actions = document.createElement("div");
    actions.className = "inbox-card-actions";

    const actionGroup = document.createElement("div");
    actionGroup.className = "inbox-action-group";

    if (item.kind === "text") {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "inbox-action-btn inbox-action-btn--primary";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () => {
        void copyTextSafe(item.textContent || item.title || "", "已复制文本");
      });
      actionGroup.appendChild(copyBtn);
    } else if (item.kind === "link") {
      if (isSafeHttpUrl(item.url)) {
        const openLink = document.createElement("a");
        openLink.className = "inbox-action-btn inbox-action-btn--primary";
        openLink.href = item.url.trim();
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = "打开";
        actionGroup.appendChild(openLink);
      } else {
        const warnTag = document.createElement("span");
        warnTag.className = "meta-tag";
        warnTag.textContent = "非安全链接已拦截";
        actionGroup.appendChild(warnTag);
      }

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "inbox-action-btn";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () => {
        void copyTextSafe(item.url || item.textContent || "", "已复制链接");
      });
      actionGroup.appendChild(copyBtn);
    } else {
      if (canInlinePreview(item)) {
        const isPreviewOpen = state.openPreviews.has(item.id);
        const isLoadingPreview = state.previewLoadingIds.has(item.id);
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "inbox-action-btn";
        previewBtn.disabled = isLoadingPreview;
        previewBtn.textContent = isLoadingPreview
          ? "加载预览…"
          : isPreviewOpen
            ? "收起预览"
            : "预览";
        previewBtn.addEventListener("click", () => {
          void handleTogglePreview(item);
        });
        actionGroup.appendChild(previewBtn);
      }

      const isDownloading = state.downloadingInboxIds.has(item.id);
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "inbox-action-btn inbox-action-btn--primary";
      saveBtn.disabled = isDownloading;
      saveBtn.textContent = isDownloading ? "准备下载…" : "保存到手机";
      saveBtn.addEventListener("click", () => {
        void handleDownloadInboxItem(item);
      });
      actionGroup.appendChild(saveBtn);
    }

    const isAcking = state.ackingInboxIds.has(item.id);
    const ackBtn = document.createElement("button");
    ackBtn.type = "button";
    ackBtn.className = "inbox-ack-btn";
    ackBtn.disabled = isAcking;
    ackBtn.textContent = isAcking ? "清理中…" : "已取走，清理云端";
    ackBtn.addEventListener("click", () => {
      void handleAckInboxItem(item);
    });

    actions.appendChild(actionGroup);
    actions.appendChild(ackBtn);
    card.appendChild(actions);
    els.inboxList.appendChild(card);
  }
}

async function refreshInbox({ silent = true, forceRender = false } = {}) {
  els.authBanner.hidden = Boolean(state.token) || state.isClaimingPair;
  if (!state.token) {
    state.inboxItems = [];
    state.openPreviews.clear();
    renderInboxList({ force: true });
    return;
  }
  if (state.isRefreshingInbox) {
    return;
  }

  state.isRefreshingInbox = true;
  els.refreshInboxBtn.disabled = true;
  try {
    const data = await fetchInboxQueue({ token: state.token });
    const items = Array.isArray(data.items) ? data.items : [];
    const activeIds = new Set(items.map((item) => item.id));
    for (const previewId of state.openPreviews.keys()) {
      if (!activeIds.has(previewId)) {
        state.openPreviews.delete(previewId);
      }
    }
    state.inboxItems = items;
    state.usedBytes = Number(data.usedBytes ?? state.usedBytes ?? 0);
    state.quotaBytes = Number(data.quotaBytes ?? state.quotaBytes ?? 891289600);
    state.pendingCount = Number(data.pendingCount ?? state.pendingCount ?? 0);
    updateQuotaPill(data);
    setInboxAlert("");
    renderInboxList({ force: forceRender });
    if (!silent) {
      showToast("已刷新来自电脑收件箱");
    }
  } catch (err) {
    updateQuotaPill({ errorState: err.status === 401 ? "口令无效" : "连接异常" });
    if (!silent) {
      setInboxAlert(err?.message || "刷新收件箱失败", "danger");
    }
  } finally {
    state.isRefreshingInbox = false;
    els.refreshInboxBtn.disabled = false;
  }
}

async function handleTogglePreview(item) {
  if (!state.token || state.previewLoadingIds.has(item.id)) return;
  if (state.openPreviews.has(item.id)) {
    state.openPreviews.delete(item.id);
    renderInboxList({ force: true });
    return;
  }

  setInboxAlert("");
  state.previewLoadingIds.add(item.id);
  renderInboxList({ force: true });
  try {
    const ticketRes = await requestDownloadTicket(item.id, { token: state.token });
    const inlineUrl = resolveApiPath(ticketRes?.inlinePath);
    if (!inlineUrl) {
      throw new Error("服务端未返回有效的预览地址");
    }
    state.openPreviews.set(item.id, { kind: item.kind, url: inlineUrl });
  } catch (err) {
    setInboxAlert(err?.message || "加载预览失败", "danger");
    if (err?.status === 404) {
      void refreshInbox({ silent: true, forceRender: true });
    }
  } finally {
    state.previewLoadingIds.delete(item.id);
    renderInboxList({ force: true });
  }
}

async function handleDownloadInboxItem(item) {
  if (!state.token || state.downloadingInboxIds.has(item.id)) return;
  setInboxAlert("");
  state.downloadingInboxIds.add(item.id);
  renderInboxList({ force: true });
  try {
    const ticketRes = await requestDownloadTicket(item.id, { token: state.token });
    const downloadUrl = resolveApiPath(ticketRes?.downloadPath);
    if (!downloadUrl) {
      throw new Error("服务端未返回有效的下载链接");
    }

    const link = document.createElement("a");
    link.href = downloadUrl;
    if (item.filename) {
      link.download = item.filename;
    }
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();

    if (typeof window.DesktopDropNative === "undefined") {
      showToast("已触发浏览器下载");
    }
  } catch (err) {
    setInboxAlert(err?.message || "发起下载失败", "danger");
    if (err?.status === 404) {
      void refreshInbox({ silent: true, forceRender: true });
    }
  } finally {
    state.downloadingInboxIds.delete(item.id);
    renderInboxList({ force: true });
  }
}

async function handleAckInboxItem(item) {
  if (!state.token || state.ackingInboxIds.has(item.id)) return;
  setInboxAlert("");
  state.ackingInboxIds.add(item.id);
  renderInboxList({ force: true });
  try {
    await ackInboxItem(item.id, { token: state.token });
    state.inboxItems = state.inboxItems.filter((entry) => entry.id !== item.id);
    state.openPreviews.delete(item.id);
    showToast("已确认取走并清理云端");
    renderInboxList({ force: true });
    await refreshRecentAndQuota({ silent: true });
  } catch (err) {
    setInboxAlert(err?.message || "清理云端失败", "danger");
    if (err?.status === 404) {
      state.inboxItems = state.inboxItems.filter((entry) => entry.id !== item.id);
      state.openPreviews.delete(item.id);
    }
  } finally {
    state.ackingInboxIds.delete(item.id);
    renderInboxList({ force: true });
  }
}

function switchTab(tab) {
  const next = tab === "inbox" ? "inbox" : "send";
  state.activeTab = next;
  const isSend = next === "send";

  els.tabSendBtn.classList.toggle("is-active", isSend);
  els.tabSendBtn.setAttribute("aria-selected", isSend ? "true" : "false");
  els.tabInboxBtn.classList.toggle("is-active", !isSend);
  els.tabInboxBtn.setAttribute("aria-selected", !isSend ? "true" : "false");

  els.sendTabPanel.hidden = !isSend;
  els.inboxTabPanel.hidden = isSend;

  if (state.token) {
    void refreshInbox({ silent: true });
  }
}

function stopInboxPolling() {
  if (state.inboxPollTimer !== null) {
    clearInterval(state.inboxPollTimer);
    state.inboxPollTimer = null;
  }
}

function startInboxPolling() {
  stopInboxPolling();
  if (!state.token || document.visibilityState === "hidden") {
    return;
  }
  state.inboxPollTimer = setInterval(() => {
    if (document.visibilityState === "visible" && state.token) {
      void refreshInbox({ silent: true });
    }
  }, INBOX_POLL_INTERVAL_MS);
}

function wireEvents() {
  els.shareText.addEventListener("input", () => {
    setComposerAlert("");
    syncComposerUi();
  });

  els.shareText.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      sendAllItems();
    }
  });

  els.clearTextBtn.addEventListener("click", () => {
    els.shareText.value = "";
    syncComposerUi();
    els.shareText.focus();
  });

  els.pasteBtn.addEventListener("click", async () => {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      els.shareText.focus();
      showToast("请长按输入框并选择「粘贴」");
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip || !clip.trim()) {
        showToast("剪贴板暂无文本内容");
        return;
      }
      els.shareText.value = clip.trim();
      setComposerAlert("");
      syncComposerUi();
      showToast("已填入剪贴板内容");
    } catch {
      els.shareText.focus();
      showToast("请在系统提示中允许粘贴，或长按输入框粘贴");
    }
  });

  els.pickMediaBtn.addEventListener("click", () => {
    if (state.isUploading) return;
    els.mediaInput.click();
  });

  const appendPickedFiles = (pickedFiles) => {
    const valid = Array.from(pickedFiles || []).filter(Boolean);
    if (valid.length === 0) return;
    state.pendingResume = null;
    hideProgressPanel();
    setComposerAlert("");
    state.selectedFiles.push(...valid);
    renderSelectedFiles();
  };

  els.mediaInput.addEventListener("change", () => {
    const picked = Array.from(els.mediaInput.files || []);
    els.mediaInput.value = "";
    appendPickedFiles(picked);
  });

  const composerCard = document.querySelector(".composer-card");
  if (composerCard) {
    let mobileDragDepth = 0;
    const hasFiles = (evt) =>
      Array.from(evt.dataTransfer?.types || []).includes("Files");
    composerCard.addEventListener("dragenter", (evt) => {
      if (!hasFiles(evt) || state.isUploading) return;
      evt.preventDefault();
      mobileDragDepth += 1;
      composerCard.classList.add("is-dragover");
    });
    composerCard.addEventListener("dragover", (evt) => {
      if (!hasFiles(evt) || state.isUploading) return;
      evt.preventDefault();
      if (evt.dataTransfer) {
        evt.dataTransfer.dropEffect = "copy";
      }
    });
    composerCard.addEventListener("dragleave", (evt) => {
      if (!hasFiles(evt) && mobileDragDepth === 0) return;
      mobileDragDepth = Math.max(0, mobileDragDepth - 1);
      if (mobileDragDepth === 0) {
        composerCard.classList.remove("is-dragover");
      }
    });
    composerCard.addEventListener("drop", (evt) => {
      if (!hasFiles(evt) || state.isUploading) return;
      evt.preventDefault();
      mobileDragDepth = 0;
      composerCard.classList.remove("is-dragover");
      const dropped = Array.from(evt.dataTransfer?.files || []);
      if (dropped.length > 0) {
        appendPickedFiles(dropped);
      }
    });
  }

  document.addEventListener("paste", (evt) => {
    if (state.isUploading || state.activeTab !== "send") return;
    if (els.settingsDialog.open) return;
    const dt = evt.clipboardData;
    if (!dt) return;
    const pastedFiles = [];
    if (dt.files && dt.files.length > 0) {
      for (const f of dt.files) pastedFiles.push(f);
    } else if (dt.items) {
      for (const item of dt.items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length > 0) {
      evt.preventDefault();
      appendPickedFiles(pastedFiles);
    }
  });

  els.useAsCoverCheckbox.addEventListener("change", syncComposerUi);

  els.sendBtn.addEventListener("click", sendAllItems);

  els.cancelUploadBtn.addEventListener("click", () => {
    state.abortController?.abort();
  });

  els.resumeUploadBtn.addEventListener("click", resumePendingUpload);

  els.discardRetryBtn.addEventListener("click", () => {
    state.pendingResume = null;
    hideProgressPanel();
    setComposerAlert("");
  });

  els.quotaPill.addEventListener("click", () => {
    if (!state.token) {
      openSettingsDialog();
    } else if (state.activeTab === "inbox") {
      void refreshInbox({ silent: false });
    } else {
      void refreshRecentAndQuota({ silent: false });
    }
  });

  els.tabSendBtn.addEventListener("click", () => switchTab("send"));
  els.tabInboxBtn.addEventListener("click", () => switchTab("inbox"));

  els.refreshRecentBtn.addEventListener("click", () => {
    void refreshRecentAndQuota({ silent: false });
  });

  els.refreshInboxBtn.addEventListener("click", () => {
    void refreshInbox({ silent: false });
  });

  els.settingsBtn.addEventListener("click", openSettingsDialog);
  els.openSettingsFromBannerBtn.addEventListener("click", openSettingsDialog);
  els.closeSettingsBtn.addEventListener("click", closeSettingsDialog);

  els.settingsDialog.addEventListener("click", (e) => {
    if (e.target === els.settingsDialog) {
      closeSettingsDialog();
    }
  });

  els.toggleTokenVisBtn.addEventListener("click", () => {
    const isHidden = els.tokenInput.type === "password";
    els.tokenInput.type = isHidden ? "text" : "password";
    els.toggleTokenVisBtn.textContent = isHidden ? "隐藏" : "显示";
  });

  els.tokenInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSaveAndTestToken();
    }
  });

  els.saveAndTestTokenBtn.addEventListener("click", handleSaveAndTestToken);

  els.clearTokenBtn.addEventListener("click", () => {
    state.token = "";
    writeStoredToken("");
    stopInboxPolling();
    state.inboxItems = [];
    state.openPreviews.clear();
    els.tokenInput.value = "";
    applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();
    setTokenTestStatus("已清除本地口令", "info");
    renderInboxList({ force: true });
    void refreshRecentAndQuota({ silent: true });
  });

  els.copyCurrentTokenBtn.addEventListener("click", () => {
    if (!state.token) {
      setTokenTestStatus("当前未配对口令", "warning");
      return;
    }
    copyTextSafe(state.token, "已复制当前口令（可用于快捷指令）");
  });

  els.copyApiUrlBtn.addEventListener("click", () => {
    copyTextSafe(`${window.location.origin}/api/items`, "已复制接口地址");
  });

  els.copyAuthHeaderBtn.addEventListener("click", () => {
    const tok = els.tokenInput.value.trim() || state.token;
    if (!tok) {
      setTokenTestStatus("请先输入或保存 Token 后再复制 Authorization 值", "warning");
      return;
    }
    copyTextSafe(`Bearer ${tok}`, "已复制 Authorization 请求头值");
  });

  els.switchServerBtn?.addEventListener("click", () => {
    if (typeof window.DesktopDropNative?.openServerSetup === "function") {
      closeSettingsDialog();
      window.DesktopDropNative.openServerSetup();
    }
  });

  els.applyPwaUpdateBtn?.addEventListener("click", () => {
    window.location.reload();
  });

  els.checkUpdateBtn?.addEventListener("click", () => {
    void handleManualUpdateCheck();
  });

  els.themeModeGroup?.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".theme-segmented-btn[data-theme-mode]");
    if (!btn) return;
    applyThemeMode(btn.dataset.themeMode, { persist: true, announce: true });
  });

  darkMediaQuery?.addEventListener("change", () => {
    syncThemeControls();
    if (readStoredTheme() === "system" && typeof window.DesktopDropNative?.setThemeMode === "function") {
      try {
        window.DesktopDropNative.setThemeMode(darkMediaQuery.matches ? "dark" : "light");
      } catch {
        // Ignore native bridge theme sync errors
      }
    }
  });

  window.addEventListener("storage", (evt) => {
    if (evt.key === STORAGE_THEME_KEY) {
      applyThemeMode(readStoredTheme(), { persist: false, announce: false });
    }
  });
}

function readAndDeletePendingShare() {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME);
      }
    };
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.close();
        resolve(null);
        return;
      }
      let payload = null;
      const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
      const store = tx.objectStore(SHARE_STORE_NAME);
      const getReq = store.get(SHARE_LATEST_KEY);
      getReq.onsuccess = () => {
        payload = getReq.result || null;
        store.delete(SHARE_LATEST_KEY);
      };
      tx.oncomplete = () => {
        db.close();
        resolve(payload);
      };
      tx.onerror = () => {
        db.close();
        resolve(null);
      };
      tx.onabort = () => {
        db.close();
        resolve(null);
      };
    };
  });
}

function buildCombinedShareText(shared) {
  const title = typeof shared?.title === "string" ? shared.title.trim() : "";
  const text = typeof shared?.text === "string" ? shared.text.trim() : "";
  const url = typeof shared?.url === "string" ? shared.url.trim() : "";

  const parts = [];
  if (title && !text.includes(title) && title !== url) {
    parts.push(title);
  }
  if (text) {
    parts.push(text);
  }
  if (url && !text.includes(url)) {
    parts.push(url);
  }
  return parts.join("\n").trim();
}

async function consumeSharedLaunch() {
  const payload = await readAndDeletePendingShare();
  if (!payload) {
    return false;
  }

  const combinedText = buildCombinedShareText(payload);
  if (combinedText) {
    els.shareText.value = combinedText;
  }

  const sharedFiles = Array.isArray(payload.files) ? payload.files : [];
  const normalizedFiles = [];
  for (const entry of sharedFiles) {
    if (!entry || typeof entry.size !== "number" || entry.size <= 0) continue;
    if (typeof File !== "undefined" && entry instanceof File) {
      normalizedFiles.push(entry);
    } else {
      normalizedFiles.push(
        new File([entry], entry.name || "shared.bin", {
          type: entry.type || "application/octet-stream",
        }),
      );
    }
  }
  if (normalizedFiles.length > 0) {
    state.selectedFiles.push(...normalizedFiles);
    renderSelectedFiles();
  } else {
    syncComposerUi();
  }

  return Boolean(combinedText || normalizedFiles.length > 0);
}

function createVirtualNativeFile({ name, type, size, url }) {
  return {
    name,
    type,
    size,
    isVirtualNativeFile: true,
    slice(start = 0, end = size) {
      const clampedStart = Math.max(0, Math.min(Number(start) || 0, size));
      const clampedEnd = Math.max(clampedStart, Math.min(Number(end) ?? size, size));
      return {
        size: clampedEnd - clampedStart,
        arrayBuffer: async () => {
          const r = await fetch(`${url}?start=${clampedStart}&end=${clampedEnd}`);
          if (!r.ok) {
            throw new Error(`读取分享分片失败 (${r.status})`);
          }
          return r.arrayBuffer();
        },
      };
    },
  };
}

async function consumeAndroidNativeShare() {
  if (typeof window.DesktopDropNative?.consumePendingShareJson !== "function") {
    return false;
  }

  let rawJson = "";
  try {
    rawJson = window.DesktopDropNative.consumePendingShareJson() || "";
  } catch {
    return false;
  }
  if (!rawJson || typeof rawJson !== "string" || !rawJson.trim()) {
    return false;
  }

  let payload;
  try {
    payload = JSON.parse(rawJson);
  } catch {
    setComposerAlert("解析系统分享内容失败", "danger");
    return false;
  }
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const combinedText = buildCombinedShareText({
    title: payload.title,
    text: payload.text,
  });
  if (combinedText) {
    els.shareText.value = combinedText;
  }

  const entries = Array.isArray(payload.files) ? payload.files : [];
  const queuedFiles = [];
  try {
    for (const entry of entries) {
      if (!entry || typeof entry.url !== "string" || !entry.url.startsWith("/__android_share/")) {
        continue;
      }
      const size = Number(entry.size);
      if (!Number.isFinite(size) || size <= 0) {
        continue;
      }
      const name =
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : "shared.bin";
      const type =
        typeof entry.type === "string" && entry.type.trim()
          ? entry.type.trim()
          : "application/octet-stream";
      const url = entry.url;

      if (size <= LIMITS.MAX_DIRECT_BYTES) {
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`读取分享文件失败 (${res.status})`);
        }
        const blob = await res.blob();
        queuedFiles.push(new File([blob], name, { type }));
      } else {
        queuedFiles.push(createVirtualNativeFile({ name, type, size, url }));
      }
    }
  } catch (err) {
    if (combinedText) {
      syncComposerUi();
    }
    setComposerAlert(err?.message || "读取系统分享文件失败", "danger");
    return Boolean(combinedText);
  }

  if (!combinedText && queuedFiles.length === 0) {
    return false;
  }

  if (!state.isUploading) {
    state.pendingResume = null;
    hideProgressPanel();
  }

  if (queuedFiles.length > 0) {
    state.selectedFiles.push(...queuedFiles);
    renderSelectedFiles();
  } else {
    syncComposerUi();
  }

  if (!state.isClaimingPair) {
    setComposerAlert("已从系统分享接收内容，点击发送即可直传电脑", "info");
  }
  return true;
}

async function claimPairingCodeOnLoad(pairCode) {
  state.isClaimingPair = true;
  els.authBanner.hidden = true;
  setComposerAlert("正在自动完成扫码配对…", "info");

  try {
    const res = await claimPairCode({ code: pairCode });
    state.token = String(res.token).trim();
    writeStoredToken(state.token);
    state.isClaimingPair = false;
    applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();

    try {
      const health = await fetchHealth({ token: state.token });
      state.usedBytes = Number(health.usedBytes ?? 0);
      state.quotaBytes = Number(health.quotaBytes ?? 891289600);
      state.pendingCount = Number(health.pendingCount ?? 0);
      updateQuotaPill(health);
    } catch {
      // refreshRecentAndQuota below handles status update
    }

    await Promise.all([
      refreshRecentAndQuota({ silent: true }),
      refreshInbox({ silent: true, forceRender: true }),
    ]);
    startInboxPolling();
    setComposerAlert("扫码配对成功，已自动连接电脑桌面直传", "success");
    showToast("扫码配对成功");
  } catch (err) {
    state.isClaimingPair = false;
    els.authBanner.hidden = Boolean(state.token);
    applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();
    setComposerAlert(
      err?.message || "配对码无效或已过期，请在电脑端重新点击扫码连接",
      "danger",
    );
  }
}

let swRegistration = null;
let lastSwUpdateCheckAt = 0;

function showPwaUpdateReady(title = "发现手机端新版本", desc = "最新页面资源已准备就绪，点击立即刷新生效") {
  if (!els.pwaUpdateBanner) return;
  if (els.pwaUpdateTitle) els.pwaUpdateTitle.textContent = title;
  if (els.pwaUpdateDesc) els.pwaUpdateDesc.textContent = desc;
  els.pwaUpdateBanner.hidden = false;
}

async function checkSwUpdateNow({ force = false } = {}) {
  if (!swRegistration) return false;
  const now = Date.now();
  if (!force && now - lastSwUpdateCheckAt < 60_000) {
    return false;
  }
  lastSwUpdateCheckAt = now;
  try {
    await swRegistration.update();
    return Boolean(swRegistration.waiting || swRegistration.installing);
  } catch {
    return false;
  }
}

async function handleManualUpdateCheck() {
  if (typeof window.DesktopDropNative?.checkForUpdate === "function") {
    window.DesktopDropNative.checkForUpdate();
    return;
  }

  if (!els.checkUpdateBtn) return;
  els.checkUpdateBtn.disabled = true;
  if (els.appUpdateHint) {
    els.appUpdateHint.textContent = "正在检查页面与安装包更新…";
  }
  try {
    const swUpdated = await checkSwUpdateNow({ force: true });
    let manifest = null;
    try {
      const res = await fetch(`/app-update.json?t=${Date.now()}`, { cache: "no-store" });
      if (res.ok) manifest = await res.json();
    } catch {
      manifest = null;
    }

    if (swUpdated) {
      showPwaUpdateReady();
      if (els.appUpdateHint) {
        els.appUpdateHint.textContent = "已获取新版本，点击页面上方「立即更新」刷新生效";
      }
      showToast("发现页面新版本，请点击立即更新");
    } else if (manifest?.versionName) {
      if (els.appUpdateHint) {
        els.appUpdateHint.textContent = `当前网页已是最新（服务端 APK 最新 v${manifest.versionName}）`;
      }
      showToast(`网页已是最新（APK 最新 v${manifest.versionName}）`);
    } else {
      if (els.appUpdateHint) {
        els.appUpdateHint.textContent = "当前网页已是最新版本";
      }
      showToast("当前已是最新版本");
    }
  } finally {
    els.checkUpdateBtn.disabled = false;
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;

  const hadController = Boolean(navigator.serviceWorker.controller);
  let updateNotified = false;

  const notifyUpdate = () => {
    if (updateNotified) return;
    updateNotified = true;
    showPwaUpdateReady();
    if (!state.isUploading) {
      showToast("手机端已更新，点击「立即更新」生效");
    }
  };

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) {
      notifyUpdate();
    }
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        swRegistration = reg;
        lastSwUpdateCheckAt = Date.now();
        if (reg.waiting && hadController) {
          notifyUpdate();
        }
        reg.addEventListener("updatefound", () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) {
              notifyUpdate();
            }
          });
        });
      })
      .catch(() => {});
  });
}

async function init() {
  state.token = readStoredToken();

  const urlParams = new URLSearchParams(window.location.search);
  const pairCode = (urlParams.get("pair") || "").trim();
  const hasShared = urlParams.get("shared") === "1";

  if (pairCode || hasShared) {
    urlParams.delete("pair");
    urlParams.delete("shared");
    const qs = urlParams.toString();
    const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", cleanUrl);
  }

  wireEvents();
  window.addEventListener("desktopdrop:native-share", () => {
    void consumeAndroidNativeShare();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void checkSwUpdateNow({ force: false });
      if (state.token) {
        void refreshInbox({ silent: true });
      }
      startInboxPolling();
    } else {
      stopInboxPolling();
    }
  });
  applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  syncSettingsDrawerState();
  syncComposerUi();
  registerServiceWorker();

  if (hasShared) {
    const loadedShare = await consumeSharedLaunch();
    if (loadedShare && !pairCode) {
      setComposerAlert("已填入系统分享内容，确认后点击「发送到桌面」", "info");
    }
  }

  await consumeAndroidNativeShare();

  if (pairCode) {
    await claimPairingCodeOnLoad(pairCode);
  } else {
    await Promise.all([
      refreshRecentAndQuota({ silent: true }),
      refreshInbox({ silent: true, forceRender: true }),
    ]);
    startInboxPolling();
  }
}

void init();
