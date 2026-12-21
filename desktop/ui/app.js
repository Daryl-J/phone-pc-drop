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

const VIEW_TITLES = Object.freeze({
  overview: "概览",
  all: "全部收件",
  video: "纯视频",
  image: "图片",
  link: "平台链接",
  text: "文本",
  file: "文件",
  outbox: "发给手机",
});

const VIEW_ORDER = Object.freeze([
  "overview",
  "all",
  "video",
  "image",
  "link",
  "text",
  "file",
  "outbox",
]);

const THEME_STORAGE_KEY = "dd-color-scheme";
const FONT_STORAGE_KEY = "dd-font-scale";
const FONT_SCALE_ORDER = Object.freeze(["compact", "default", "large"]);
const FONT_SCALE_META = Object.freeze({
  compact: { label: "紧凑 92%", chip: "A-" },
  default: { label: "标准 100%", chip: "A" },
  large: { label: "舒适大字 112%", chip: "A+" },
});

const MAX_UPLOAD_BYTES = 262144000;

const state = {
  allItems: [],
  activeView: "overview",
  q: "",
  syncStatus: null,
  health: null,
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
  outboxItems: [],
  sendingFiles: false,
  sendAbortController: null,
  sendProgressFloor: 0,
};

const els = {
  titlebarDrag: document.getElementById("titlebarDrag"),
  fontCycleBtn: document.getElementById("fontCycleBtn"),
  fontCycleLabel: document.getElementById("fontCycleLabel"),
  themeToggleBtn: document.getElementById("themeToggleBtn"),
  winControls: document.getElementById("winControls"),
  winMinBtn: document.getElementById("winMinBtn"),
  winMaxBtn: document.getElementById("winMaxBtn"),
  winCloseBtn: document.getElementById("winCloseBtn"),
  mainStage: document.getElementById("mainStage"),
  themeModeGroup: document.getElementById("themeModeGroup"),
  themeSystemLabel: document.getElementById("themeSystemLabel"),
  fontScaleGroup: document.getElementById("fontScaleGroup"),

  sidebarNav: document.getElementById("sidebarNav"),
  navCountAll: document.getElementById("navCountAll"),
  navCountVideo: document.getElementById("navCountVideo"),
  navCountImage: document.getElementById("navCountImage"),
  navCountLink: document.getElementById("navCountLink"),
  navCountText: document.getElementById("navCountText"),
  navCountFile: document.getElementById("navCountFile"),
  navCountOutbox: document.getElementById("navCountOutbox"),

  syncStatusPill: document.getElementById("syncStatusPill"),
  syncDot: document.getElementById("syncDot"),
  syncStatusText: document.getElementById("syncStatusText"),
  appVersionText: document.getElementById("appVersionText"),

  stageTitle: document.getElementById("stageTitle"),
  itemCountBadge: document.getElementById("itemCountBadge"),
  searchInput: document.getElementById("searchInput"),
  syncNowBtn: document.getElementById("syncNowBtn"),
  sendToPhoneBtn: document.getElementById("sendToPhoneBtn"),
  openDropDirBtn: document.getElementById("openDropDirBtn"),
  pairQrBtn: document.getElementById("pairQrBtn"),
  settingsBtn: document.getElementById("settingsBtn"),

  setupBanner: document.getElementById("setupBanner"),
  openSettingsFromBannerBtn: document.getElementById("openSettingsFromBannerBtn"),

  overviewView: document.getElementById("overviewView"),
  collectionView: document.getElementById("collectionView"),
  heroSendBtn: document.getElementById("heroSendBtn"),
  heroPairBtn: document.getElementById("heroPairBtn"),

  statusCloudCard: document.getElementById("statusCloudCard"),
  statusCloudBadge: document.getElementById("statusCloudBadge"),
  statusCloudValue: document.getElementById("statusCloudValue"),
  statusCloudMeta: document.getElementById("statusCloudMeta"),

  statusDropDirCard: document.getElementById("statusDropDirCard"),
  statusDropDirValue: document.getElementById("statusDropDirValue"),
  statusDropDirMeta: document.getElementById("statusDropDirMeta"),

  statusFfmpegBadge: document.getElementById("statusFfmpegBadge"),
  statusFfmpegValue: document.getElementById("statusFfmpegValue"),
  statusFfmpegMeta: document.getElementById("statusFfmpegMeta"),

  statusLoopbackCard: document.getElementById("statusLoopbackCard"),
  statusLoopbackBadge: document.getElementById("statusLoopbackBadge"),
  statusLoopbackMeta: document.getElementById("statusLoopbackMeta"),

  recentCountHint: document.getElementById("recentCountHint"),
  recentViewAllBtn: document.getElementById("recentViewAllBtn"),
  recentGrid: document.getElementById("recentGrid"),
  recentEmpty: document.getElementById("recentEmpty"),
  recentPairBtn: document.getElementById("recentPairBtn"),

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
  settingsVersionBadge: document.getElementById("settingsVersionBadge"),
  settingsUpdateHint: document.getElementById("settingsUpdateHint"),
  checkDesktopUpdateBtn: document.getElementById("checkDesktopUpdateBtn"),
  openDesktopReleaseLink: document.getElementById("openDesktopReleaseLink"),
  cancelSettingsBtn: document.getElementById("cancelSettingsBtn"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),

  sendDialog: document.getElementById("sendDialog"),
  closeSendBtn: document.getElementById("closeSendBtn"),
  sendComposer: document.getElementById("sendComposer"),
  sendTextInput: document.getElementById("sendTextInput"),
  sendPickFilesBtn: document.getElementById("sendPickFilesBtn"),
  sendFileInput: document.getElementById("sendFileInput"),
  sendTextBtn: document.getElementById("sendTextBtn"),
  sendStatusAlert: document.getElementById("sendStatusAlert"),
  sendProgressBox: document.getElementById("sendProgressBox"),
  sendProgressLabel: document.getElementById("sendProgressLabel"),
  sendProgressPct: document.getElementById("sendProgressPct"),
  sendCancelUploadBtn: document.getElementById("sendCancelUploadBtn"),
  sendProgressFill: document.getElementById("sendProgressFill"),
  refreshOutboxBtn: document.getElementById("refreshOutboxBtn"),
  sendOutboxList: document.getElementById("sendOutboxList"),
  sendOutboxEmpty: document.getElementById("sendOutboxEmpty"),
  dropOverlay: document.getElementById("dropOverlay"),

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

function tailFolderLabel(dirPath) {
  const clean = String(dirPath || "").replace(/[\\/]+$/, "");
  if (!clean) return "手机直传\\";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] || clean;
  return `${last}\\`;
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

/* ==========================================================================
   Tauri v2 Frameless Window Controls (Hidden in regular browser)
   ========================================================================== */

function getTauriWindow() {
  const tauriWin = window.__TAURI__?.window;
  if (!tauriWin) return null;
  if (typeof tauriWin.getCurrentWindow === "function") {
    try {
      return tauriWin.getCurrentWindow();
    } catch {
      return null;
    }
  }
  if (tauriWin.appWindow) {
    return tauriWin.appWindow;
  }
  return null;
}

function initWindowControls() {
  const appWindow = getTauriWindow();
  if (!appWindow || !els.winControls) {
    return;
  }

  els.winControls.hidden = false;

  els.winMinBtn?.addEventListener("click", () => {
    void Promise.resolve(appWindow.minimize?.()).catch(() => {});
  });

  els.winMaxBtn?.addEventListener("click", () => {
    void Promise.resolve(appWindow.toggleMaximize?.()).catch(() => {});
  });

  els.winCloseBtn?.addEventListener("click", () => {
    const hidePromise =
      typeof appWindow.hide === "function"
        ? appWindow.hide()
        : appWindow.close?.();
    void Promise.resolve(hidePromise).catch(() => {});
  });

  els.titlebarDrag?.addEventListener("dblclick", (evt) => {
    if (evt.target.closest("button")) return;
    void Promise.resolve(appWindow.toggleMaximize?.()).catch(() => {});
  });
}

/* ==========================================================================
   Theme (System / Editorial Light / Warm Charcoal Dark) & Font Scale
   ========================================================================== */

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function getColorSchemeMeta() {
  return document.querySelector('meta[name="color-scheme"]');
}

function readStoredTheme() {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    return val === "light" || val === "dark" ? val : "system";
  } catch {
    return "system";
  }
}

function getSystemScheme() {
  return darkMediaQuery.matches ? "dark" : "light";
}

function getResolvedTheme() {
  const mode = readStoredTheme();
  return mode === "system" ? getSystemScheme() : mode;
}

function syncThemeControls() {
  const mode = readStoredTheme();
  const sysIsDark = darkMediaQuery.matches;

  if (els.themeSystemLabel) {
    els.themeSystemLabel.textContent = sysIsDark
      ? "跟随系统（深色）"
      : "跟随系统（浅色）";
  }

  if (els.themeModeGroup) {
    for (const btn of els.themeModeGroup.querySelectorAll(".segmented-btn[data-theme-mode]")) {
      btn.setAttribute("aria-checked", String(btn.dataset.themeMode === mode));
    }
  }

  if (els.themeToggleBtn) {
    const resolved = getResolvedTheme();
    const label =
      resolved === "dark"
        ? "当前暖炭黑夜，点击切回浅色（Ctrl+Shift+L）"
        : "当前暖白日间，点击切换黑夜（Ctrl+Shift+L）";
    els.themeToggleBtn.title = label;
    els.themeToggleBtn.setAttribute("aria-label", label);
  }
}

function applyThemeMode(mode, { persist = true, announce = false } = {}) {
  const safeMode = mode === "light" || mode === "dark" ? mode : "system";
  const meta = getColorSchemeMeta();
  const nextContent = safeMode === "system" ? "light dark" : safeMode;

  if (meta && meta.content !== nextContent) {
    document.documentElement.classList.add("theme-switching");
    meta.content = nextContent;
    void document.documentElement.offsetHeight;
    requestAnimationFrame(() => {
      document.documentElement.classList.remove("theme-switching");
    });
  } else if (meta) {
    meta.content = nextContent;
  }

  if (persist) {
    try {
      if (safeMode === "system") {
        localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        localStorage.setItem(THEME_STORAGE_KEY, safeMode);
      }
    } catch {
      // ignore storage errors
    }
  }

  syncThemeControls();

  if (announce) {
    const text =
      safeMode === "dark"
        ? "已切换至暖炭黑夜模式"
        : safeMode === "light"
          ? "已切换至暖白日间模式"
          : `已恢复跟随系统（当前${darkMediaQuery.matches ? "深色" : "浅色"}）`;
    showToast(text);
  }
}

function toggleThemeQuick() {
  const currentRendered = getResolvedTheme();
  const target = currentRendered === "dark" ? "light" : "dark";
  const nextMode = target === getSystemScheme() ? "system" : target;
  applyThemeMode(nextMode, { persist: true, announce: true });
}

function readStoredFontScale() {
  try {
    const val = localStorage.getItem(FONT_STORAGE_KEY);
    return Object.hasOwn(FONT_SCALE_META, val) ? val : "default";
  } catch {
    return "default";
  }
}

function syncFontScaleControls(scale) {
  const meta = FONT_SCALE_META[scale] || FONT_SCALE_META.default;
  if (els.fontCycleLabel) {
    els.fontCycleLabel.textContent = meta.chip;
  }
  if (els.fontCycleBtn) {
    const tip = `字体大小：${meta.label}（点击切换，或按 Ctrl + / - / 0）`;
    els.fontCycleBtn.title = tip;
    els.fontCycleBtn.setAttribute("aria-label", tip);
  }
  if (els.fontScaleGroup) {
    for (const btn of els.fontScaleGroup.querySelectorAll(".segmented-btn[data-font-scale]")) {
      btn.setAttribute("aria-checked", String(btn.dataset.fontScale === scale));
    }
  }
}

function applyFontScale(scale, { persist = true, announce = false } = {}) {
  const safeScale = Object.hasOwn(FONT_SCALE_META, scale) ? scale : "default";
  if (safeScale === "default") {
    delete document.documentElement.dataset.fontScale;
  } else {
    document.documentElement.dataset.fontScale = safeScale;
  }

  if (persist) {
    try {
      if (safeScale === "default") {
        localStorage.removeItem(FONT_STORAGE_KEY);
      } else {
        localStorage.setItem(FONT_STORAGE_KEY, safeScale);
      }
    } catch {
      // ignore storage errors
    }
  }

  syncFontScaleControls(safeScale);

  if (announce) {
    showToast(`字体大小：${FONT_SCALE_META[safeScale].label}`);
  }
}

function cycleFontScale() {
  const current = readStoredFontScale();
  const nextOrder = { default: "large", large: "compact", compact: "default" };
  applyFontScale(nextOrder[current] || "default", { persist: true, announce: true });
}

function stepFontScale(delta) {
  const current = readStoredFontScale();
  const idx = FONT_SCALE_ORDER.indexOf(current);
  const nextIdx = Math.max(0, Math.min(FONT_SCALE_ORDER.length - 1, idx + delta));
  applyFontScale(FONT_SCALE_ORDER[nextIdx], { persist: true, announce: true });
}

function initPreferences() {
  applyThemeMode(readStoredTheme(), { persist: false, announce: false });
  applyFontScale(readStoredFontScale(), { persist: false, announce: false });

  darkMediaQuery.addEventListener("change", () => {
    syncThemeControls();
  });

  window.addEventListener("storage", (evt) => {
    if (evt.key === THEME_STORAGE_KEY) {
      applyThemeMode(readStoredTheme(), { persist: false, announce: false });
    } else if (evt.key === FONT_STORAGE_KEY) {
      applyFontScale(readStoredFontScale(), { persist: false, announce: false });
    }
  });
}

/* ==========================================================================
   Status, Sidebar Badges & Overview Dashboard Rendering
   ========================================================================== */

function isCloudConfigured() {
  if (state.settings !== null) {
    return Boolean(state.settings.configured);
  }
  if (state.health !== null && typeof state.health.cloudConfigured === "boolean") {
    return state.health.cloudConfigured;
  }
  if (state.syncStatus) {
    return Boolean(state.syncStatus.configured);
  }
  return true;
}

function updateSetupBanner() {
  if (!els.setupBanner) return;
  els.setupBanner.hidden = isCloudConfigured();
}

function setNavBadge(el, count) {
  if (!el) return;
  const n = Math.max(0, Number(count) || 0);
  el.textContent = String(n);
  el.hidden = n <= 0;
}

function updateSidebarCounts() {
  let video = 0;
  let image = 0;
  let link = 0;
  let text = 0;
  let file = 0;

  for (const item of state.allItems) {
    if (item.kind === "video") video += 1;
    else if (item.kind === "image") image += 1;
    else if (item.kind === "link") link += 1;
    else if (item.kind === "file") file += 1;
    else text += 1;
  }

  const totalCount = Math.max(
    state.allItems.length,
    Number(state.health?.itemCount || 0),
  );
  const pendingOutbox = (Array.isArray(state.outboxItems) ? state.outboxItems : []).filter(
    (item) => item?.status !== "synced",
  ).length;

  setNavBadge(els.navCountAll, totalCount);
  setNavBadge(els.navCountVideo, video);
  setNavBadge(els.navCountImage, image);
  setNavBadge(els.navCountLink, link);
  setNavBadge(els.navCountText, text);
  setNavBadge(els.navCountFile, file);
  setNavBadge(els.navCountOutbox, pendingOutbox);
}

function updateOverviewStatusCards() {
  const s = state.syncStatus;
  const h = state.health;
  const configured = isCloudConfigured();

  // 1. 云端中转
  const apiHost = safeHostFromUrl(state.settings?.apiUrl || "");
  if (!configured) {
    els.statusCloudBadge.dataset.tone = "warn";
    els.statusCloudBadge.textContent = "未配置";
    els.statusCloudValue.textContent = "点击配置中转站";
    els.statusCloudMeta.textContent = "填入地址与口令后即可自动双向同步";
  } else if (s?.lastError) {
    els.statusCloudBadge.dataset.tone = "error";
    els.statusCloudBadge.textContent = "同步异常";
    els.statusCloudValue.textContent = apiHost || "云端服务";
    els.statusCloudMeta.textContent = s.lastError;
  } else {
    els.statusCloudBadge.dataset.tone = "ok";
    els.statusCloudBadge.textContent = s?.running ? "同步中" : "已连通";
    els.statusCloudValue.textContent = apiHost || "云端已就绪";
    els.statusCloudMeta.textContent = s?.lastSuccessAt
      ? `最近成功：${formatTime(s.lastSuccessAt)}`
      : "5 秒自动轮询 · 点击调整设置";
  }

  // 2. 桌面落盘目录
  const dropDir = state.dropDir || h?.dropDir || state.settings?.dropDir || "";
  els.statusDropDirValue.textContent = tailFolderLabel(dropDir);
  els.statusDropDirMeta.textContent = dropDir || "桌面\\手机直传";
  els.statusDropDirCard.title = dropDir ? `打开目录：${dropDir}` : "打开桌面落盘目录";

  // 3. 媒体引擎
  if (h && typeof h.ffmpegReady === "boolean") {
    if (h.ffmpegReady) {
      els.statusFfmpegBadge.dataset.tone = "ok";
      els.statusFfmpegBadge.textContent = "ffmpeg 就绪";
      els.statusFfmpegValue.textContent = "封面与预览已启用";
      els.statusFfmpegMeta.textContent = "自动提取视频首帧与 HEIC 预览图";
    } else {
      els.statusFfmpegBadge.dataset.tone = "warn";
      els.statusFfmpegBadge.textContent = "未安装";
      els.statusFfmpegValue.textContent = "未检测到 ffmpeg";
      els.statusFfmpegMeta.textContent = "原图与原视频无损收发不受影响";
    }
  }

  // 4. 本地回环服务
  const itemCount =
    typeof h?.itemCount === "number"
      ? Math.max(h.itemCount, state.allItems.length)
      : state.allItems.length;
  const pendingOutbox = (Array.isArray(state.outboxItems) ? state.outboxItems : []).filter(
    (item) => item?.status !== "synced",
  ).length;

  if (state.sseConnected || h?.ok) {
    els.statusLoopbackBadge.dataset.tone = "ok";
    els.statusLoopbackBadge.textContent = "运行中";
  } else {
    els.statusLoopbackBadge.dataset.tone = "warn";
    els.statusLoopbackBadge.textContent = "重连中";
  }
  els.statusLoopbackMeta.textContent =
    pendingOutbox > 0
      ? `已收 ${itemCount} 条 · 待手机取走 ${pendingOutbox} 条`
      : `已收 ${itemCount} 条 · 点击查看全部`;
}

function updateSyncIndicator() {
  const s = state.syncStatus;
  const configured = isCloudConfigured();

  if (state.health?.version) {
    if (els.appVersionText) {
      els.appVersionText.textContent = `v${state.health.version}`;
    }
    if (els.settingsVersionBadge) {
      els.settingsVersionBadge.textContent = `v${state.health.version}`;
    }
  }

  updateSetupBanner();
  updateOverviewStatusCards();

  if (!s) {
    els.syncDot.dataset.state = state.sseConnected ? "ok" : "idle";
    els.syncStatusText.textContent = state.sseConnected
      ? configured
        ? "服务就绪 · 云端已同步"
        : "服务就绪 · 未配置云端"
      : "连接本地服务…";
    return;
  }

  if (s.running) {
    els.syncDot.dataset.state = "syncing";
    els.syncStatusText.textContent = "正在同步云端…";
  } else if (!configured) {
    els.syncDot.dataset.state = "warn";
    els.syncStatusText.textContent = "服务就绪 · 待配置云端";
  } else if (s.lastError) {
    els.syncDot.dataset.state = "error";
    els.syncStatusText.textContent = "云端同步异常";
  } else if (!state.sseConnected) {
    els.syncDot.dataset.state = "warn";
    els.syncStatusText.textContent = "本地服务重连中…";
  } else {
    els.syncDot.dataset.state = "ok";
    els.syncStatusText.textContent = "服务就绪 · 云端已同步";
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

function mountQrSvg(container, svgMarkup) {
  container.replaceChildren();
  if (!svgMarkup) return;
  const doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
  const svgEl = doc.documentElement;
  if (svgEl && svgEl.nodeName.toLowerCase() === "svg") {
    container.appendChild(document.importNode(svgEl, true));
  }
}

function renderPairQr() {
  const data = state.pairData;
  if (!data) {
    els.pairQrContainer.replaceChildren();
    return;
  }
  const targetUrl = state.pairMode === "apk" ? data.apkUrl : data.webUrl;
  mountQrSvg(
    els.pairQrContainer,
    generateQrSvg(targetUrl, { size: 240, margin: 4 }),
  );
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
  els.pairQrContainer.replaceChildren();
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

async function loadHealth() {
  try {
    const data = await apiJson("/api/local/health");
    state.health = data;
    if (data.status) state.syncStatus = data.status;
    if (data.dropDir) state.dropDir = data.dropDir;
    updateSyncIndicator();
    updateSidebarCounts();
    return data;
  } catch {
    return null;
  }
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

/* ==========================================================================
   Item Filtering, Sorting & Safe DOM Card Builders (Zero innerHTML)
   ========================================================================== */

function activeKindFilter() {
  if (
    state.activeView === "video" ||
    state.activeView === "image" ||
    state.activeView === "link" ||
    state.activeView === "text" ||
    state.activeView === "file"
  ) {
    return state.activeView;
  }
  return "";
}

function matchesFilter(item) {
  const kind = activeKindFilter();
  if (kind && item.kind !== kind) {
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

function createPlayGlyph({ corner = false } = {}) {
  const wrap = document.createElement("span");
  wrap.className = corner ? "play-glyph play-glyph--corner" : "play-glyph";
  wrap.setAttribute("aria-hidden", "true");

  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("width", corner ? "14" : "18");
  svg.setAttribute("height", corner ? "14" : "18");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "currentColor");

  const pathEl = document.createElementNS(svgNs, "path");
  pathEl.setAttribute("d", "M8 5.5v13l11-6.5-11-6.5Z");
  svg.appendChild(pathEl);

  wrap.appendChild(svg);
  return wrap;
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

function openItemDetail(item) {
  if (!item) return;
  if (item.kind === "video") {
    openVideoDialog(item);
  } else if (item.kind === "image") {
    openImageDialog(item);
  } else if (item.kind === "text") {
    openTextDialog(item);
  } else {
    void handleOpenExternal(item);
  }
}

function renderRecentCard(item) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "recent-card";
  card.dataset.kind = item.kind;
  card.dataset.id = item.id;
  card.addEventListener("click", () => openItemDetail(item));

  const cover = document.createElement("div");
  cover.className = "recent-card-cover";

  const platformLabel =
    item.kind === "link"
      ? PLATFORM_LABELS[item.platform] || "网页链接"
      : item.kind === "video"
        ? "纯视频"
        : item.kind === "image"
          ? isHeicImage(item)
            ? "HEIC 原图"
            : "原图"
          : item.kind === "file"
            ? "文件"
            : "文本便签";

  if (item.kind === "image" && (!isHeicImage(item) || Boolean(item.preview_path))) {
    const img = document.createElement("img");
    img.className = "card-cover-img";
    img.loading = "lazy";
    img.src = mediaUrlFor(item, {
      preview: isHeicImage(item) && Boolean(item.preview_path),
    });
    img.alt = displayTitle(item);
    img.addEventListener("error", () => {
      cover.replaceChildren(
        createEditorialPoster(item, {
          badgeLabel: platformLabel,
          footnote: formatBytes(item.file_size),
        }),
      );
    });
    cover.appendChild(img);
  } else if ((item.kind === "link" || item.kind === "video") && item.cover_path) {
    const img = document.createElement("img");
    img.className = "card-cover-img";
    img.loading = "lazy";
    img.src = coverUrlFor(item);
    img.alt = displayTitle(item);
    img.addEventListener("error", () => {
      cover.replaceChildren(
        createEditorialPoster(item, {
          badgeLabel: platformLabel,
          footnote:
            item.kind === "video"
              ? formatBytes(item.file_size)
              : safeHostFromUrl(item.url),
        }),
      );
      if (item.kind === "video") {
        cover.appendChild(createPlayGlyph({ corner: true }));
      }
    });
    cover.appendChild(img);
    if (item.kind === "video") {
      cover.appendChild(createPlayGlyph());
    }
  } else {
    cover.appendChild(
      createEditorialPoster(item, {
        badgeLabel: platformLabel,
        footnote:
          item.kind === "video" || item.kind === "image" || item.kind === "file"
            ? formatBytes(item.file_size)
            : item.kind === "text"
              ? formatTime(item.created_at)
              : safeHostFromUrl(item.url),
      }),
    );
    if (item.kind === "video") {
      cover.appendChild(createPlayGlyph({ corner: true }));
    }
  }

  card.appendChild(cover);

  const body = document.createElement("div");
  body.className = "recent-card-body";

  const top = document.createElement("div");
  top.className = "recent-card-top";

  const badge = document.createElement("span");
  badge.className = item.kind === "link" ? "platform-badge" : "meta-tag";
  if (item.kind === "link") {
    badge.dataset.platform = item.platform || "web";
  }
  badge.textContent = platformLabel;
  top.appendChild(badge);

  const timeEl = document.createElement("span");
  timeEl.className = "recent-card-meta tabular";
  timeEl.textContent = formatTime(item.created_at);
  top.appendChild(timeEl);

  body.appendChild(top);

  const titleEl = document.createElement("p");
  titleEl.className = "recent-card-title";
  titleEl.textContent = displayTitle(item);
  body.appendChild(titleEl);

  const metaParts = [];
  if (item.author) metaParts.push(item.author);
  if (item.file_size > 0) metaParts.push(formatBytes(item.file_size));
  if (item.kind === "video" && item.duration_sec > 0) {
    metaParts.push(formatDuration(item.duration_sec));
  }
  if (item.kind === "link" && !item.author) {
    const host = safeHostFromUrl(item.url);
    if (host) metaParts.push(host);
  }
  if (metaParts.length > 0) {
    const metaEl = document.createElement("span");
    metaEl.className = "recent-card-meta tabular";
    metaEl.textContent = metaParts.join(" · ");
    body.appendChild(metaEl);
  }

  card.appendChild(body);
  return card;
}

function renderOverview() {
  updateOverviewStatusCards();
  const recent = state.allItems.slice(0, 6);
  els.recentGrid.replaceChildren();

  if (recent.length === 0) {
    els.recentGrid.hidden = true;
    els.recentEmpty.hidden = false;
    els.recentCountHint.textContent = "暂无记录";
    return;
  }

  els.recentEmpty.hidden = true;
  els.recentGrid.hidden = false;
  els.recentCountHint.textContent =
    state.allItems.length > 6
      ? `展示最新 6 条（共 ${state.allItems.length} 条）`
      : `共 ${recent.length} 条`;

  const frag = document.createDocumentFragment();
  for (const item of recent) {
    frag.appendChild(renderRecentCard(item));
  }
  els.recentGrid.appendChild(frag);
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
      frame.replaceChildren(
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
      frame.replaceChildren(
        createEditorialPoster(item, {
          badgeLabel: "纯视频",
          footnote: "",
        }),
        createPlayGlyph({ corner: true }),
      );
      frame.appendChild(bottomBadges);
    });
    frame.appendChild(img);
    frame.appendChild(createPlayGlyph());
  } else {
    frame.appendChild(
      createEditorialPoster(item, {
        badgeLabel: "纯视频",
        statusLabel: item.enrich_status === "pending" ? "提取首帧中…" : "",
        footnote: "",
      }),
    );
    frame.appendChild(createPlayGlyph({ corner: true }));
  }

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
      frame.replaceChildren(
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

function renderFileCard(item) {
  const card = document.createElement("article");
  card.className = "drop-card";
  card.dataset.kind = "file";
  card.dataset.id = item.id;

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "text-note-trigger";
  trigger.setAttribute("aria-label", `打开文件 ${displayTitle(item)}`);
  trigger.addEventListener("click", () => handleOpenExternal(item));

  const kickerRow = document.createElement("div");
  kickerRow.className = "card-kicker-row";
  const tag = document.createElement("span");
  tag.className = "meta-tag";
  const extMatch = String(item.original_filename || item.title || "").match(/\.([a-z0-9]{1,8})$/i);
  tag.textContent = extMatch ? `文件 · ${extMatch[1].toUpperCase()}` : "文件";
  kickerRow.appendChild(tag);

  const timeSpan = document.createElement("span");
  timeSpan.className = "card-meta-row tabular";
  const metaParts = [];
  if (item.file_size > 0) metaParts.push(formatBytes(item.file_size));
  const timeText = formatTime(item.created_at);
  if (timeText) metaParts.push(timeText);
  timeSpan.textContent = metaParts.join(" · ");
  kickerRow.appendChild(timeSpan);
  trigger.appendChild(kickerRow);

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = displayTitle(item);
  trigger.appendChild(title);

  if (item.mime_type) {
    const sub = document.createElement("p");
    sub.className = "card-summary";
    sub.textContent = item.mime_type;
    trigger.appendChild(sub);
  }

  card.appendChild(trigger);

  const footer = document.createElement("div");
  footer.className = "card-footer";
  footer.appendChild(
    makeButton("打开文件", "pill-btn pill-btn--sm", () => handleOpenExternal(item)),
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

function outboxKindLabel(item) {
  switch (item?.kind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "file":
      return "文件";
    case "link":
      return "链接";
    default:
      return "文本";
  }
}

function outboxTitle(item) {
  return (
    item?.filename ||
    item?.title ||
    item?.url ||
    item?.textContent ||
    "未命名条目"
  );
}

function outboxStatusText(item) {
  return item?.status === "synced" ? "手机已取走" : "待手机取走";
}

function setSendAlert(message = "", tone = "info") {
  if (!els.sendStatusAlert) return;
  if (!message) {
    els.sendStatusAlert.hidden = true;
    els.sendStatusAlert.textContent = "";
    return;
  }
  els.sendStatusAlert.dataset.tone = tone;
  els.sendStatusAlert.textContent = message;
  els.sendStatusAlert.hidden = false;
}

function setSendProgress(visible, label = "", percent = 0) {
  if (!visible) {
    state.sendProgressFloor = 0;
    els.sendProgressBox.hidden = true;
    els.sendProgressFill.style.inlineSize = "0%";
    els.sendProgressPct.textContent = "0%";
    if (els.sendCancelUploadBtn) {
      els.sendCancelUploadBtn.hidden = true;
    }
    return;
  }
  const pct = Math.max(
    state.sendProgressFloor,
    Math.min(100, Math.round(Number(percent) || 0)),
  );
  state.sendProgressFloor = pct;
  els.sendProgressBox.hidden = false;
  if (label) {
    els.sendProgressLabel.textContent = label;
  }
  els.sendProgressPct.textContent = `${pct}%`;
  els.sendProgressFill.style.inlineSize = `${pct}%`;
  if (els.sendCancelUploadBtn) {
    els.sendCancelUploadBtn.hidden = !state.sendingFiles;
  }
}

function renderOutboxList() {
  els.sendOutboxList.replaceChildren();
  const list = Array.isArray(state.outboxItems) ? state.outboxItems : [];
  if (list.length === 0) {
    els.sendOutboxEmpty.hidden = false;
    return;
  }
  els.sendOutboxEmpty.hidden = true;

  const frag = document.createDocumentFragment();
  for (const item of list) {
    const row = document.createElement("div");
    row.className = "outbox-row";
    row.dataset.id = item.id;

    const main = document.createElement("div");
    main.className = "outbox-row-main";

    const top = document.createElement("div");
    top.className = "outbox-row-top";

    const kindTag = document.createElement("span");
    kindTag.className = "meta-tag";
    kindTag.textContent = outboxKindLabel(item);
    top.appendChild(kindTag);

    const titleEl = document.createElement("span");
    titleEl.className = "outbox-row-title";
    titleEl.textContent = outboxTitle(item);
    top.appendChild(titleEl);
    main.appendChild(top);

    const meta = document.createElement("div");
    meta.className = "outbox-row-meta tabular";
    const parts = [];
    if (item.totalBytes > 0) parts.push(formatBytes(item.totalBytes));
    const t = formatTime(item.createdAt);
    if (t) parts.push(t);
    meta.textContent = parts.join(" · ");
    main.appendChild(meta);

    row.appendChild(main);

    const actions = document.createElement("div");
    actions.className = "outbox-row-actions";

    const copyPayload = String(item.textContent || item.url || "").trim();
    if (copyPayload) {
      actions.appendChild(
        makeButton("复制", "pill-btn pill-btn--sm", async () => {
          const ok = await copyTextToClipboard(copyPayload);
          showToast(ok ? "已复制内容" : "复制失败");
        }),
      );
    }

    const statusBadge = document.createElement("span");
    statusBadge.className = "outbox-status-badge";
    statusBadge.dataset.status = item.status === "synced" ? "synced" : "pending";
    statusBadge.textContent = outboxStatusText(item);
    actions.appendChild(statusBadge);

    if (item.status !== "synced") {
      const cancelBtn = makeButton(
        "撤回",
        "pill-btn pill-btn--sm pill-btn--danger-ghost",
        async () => {
          cancelBtn.disabled = true;
          try {
            await cancelOutboxItem(item.id);
          } finally {
            cancelBtn.disabled = false;
          }
        },
      );
      actions.appendChild(cancelBtn);
    }

    row.appendChild(actions);
    frag.appendChild(row);
  }
  els.sendOutboxList.appendChild(frag);
}

function renderOutboxGrid() {
  const q = state.q.trim().toLowerCase();
  const visible = (Array.isArray(state.outboxItems) ? state.outboxItems : []).filter(
    (item) => {
      if (!q) return true;
      const hay = [item.title, item.filename, item.textContent, item.url]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    },
  );

  els.itemCountBadge.textContent = `${visible.length} 条`;
  els.cardsGrid.replaceChildren();

  if (visible.length === 0) {
    els.cardsGrid.hidden = true;
    els.emptyState.hidden = false;
    els.emptyTitle.textContent = q ? "没有匹配的发往手机记录" : "还没有发往手机的内容";
    els.emptyDesc.textContent =
      "点击右上角「发给手机」、拖拽文件到窗口或直接 Ctrl+V 粘贴截图/文字即可发送到手机。";
    return;
  }

  els.emptyState.hidden = true;
  els.cardsGrid.hidden = false;

  const frag = document.createDocumentFragment();
  for (const item of visible) {
    const card = document.createElement("article");
    card.className = "drop-card";
    card.dataset.kind = item.kind || "file";
    card.dataset.id = item.id;

    const body = document.createElement("div");
    body.className = "card-body";

    const kickerRow = document.createElement("div");
    kickerRow.className = "card-kicker-row";

    const tag = document.createElement("span");
    tag.className = "meta-tag";
    tag.textContent = outboxKindLabel(item);
    kickerRow.appendChild(tag);

    const statusBadge = document.createElement("span");
    statusBadge.className = "outbox-status-badge";
    statusBadge.dataset.status = item.status === "synced" ? "synced" : "pending";
    statusBadge.textContent = outboxStatusText(item);
    kickerRow.appendChild(statusBadge);
    body.appendChild(kickerRow);

    const title = document.createElement("h2");
    title.className = "card-title";
    title.textContent = outboxTitle(item);
    body.appendChild(title);

    const snippet = String(item.textContent || item.url || "").trim();
    if (snippet && snippet !== title.textContent) {
      const summary = document.createElement("p");
      summary.className = "card-summary";
      summary.textContent = snippet;
      body.appendChild(summary);
    }

    const meta = document.createElement("div");
    meta.className = "card-meta-row tabular";
    const parts = [];
    if (item.totalBytes > 0) parts.push(formatBytes(item.totalBytes));
    const timeText = formatTime(item.createdAt);
    if (timeText) parts.push(timeText);
    meta.textContent = parts.join(" · ");
    body.appendChild(meta);

    card.appendChild(body);

    const footer = document.createElement("div");
    footer.className = "card-footer";
    if (snippet) {
      footer.appendChild(
        makeButton("复制内容", "pill-btn pill-btn--sm", async () => {
          const ok = await copyTextToClipboard(snippet);
          showToast(ok ? "已复制内容" : "复制失败");
        }),
      );
    }
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    footer.appendChild(spacer);

    if (item.status !== "synced") {
      footer.appendChild(
        makeButton(
          "撤回",
          "pill-btn pill-btn--sm pill-btn--danger-ghost",
          () => void cancelOutboxItem(item.id),
        ),
      );
    }
    card.appendChild(footer);
    frag.appendChild(card);
  }
  els.cardsGrid.appendChild(frag);
}

function renderActiveView() {
  els.stageTitle.textContent = VIEW_TITLES[state.activeView] || "桌面直传";
  updateSidebarCounts();

  for (const btn of els.sidebarNav.querySelectorAll(".nav-item[data-view]")) {
    if (btn.dataset.view === state.activeView) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }

  if (state.activeView === "overview") {
    els.overviewView.hidden = false;
    els.collectionView.hidden = true;
    const totalCount = Math.max(
      state.allItems.length,
      Number(state.health?.itemCount || 0),
    );
    els.itemCountBadge.textContent = `${totalCount} 条`;
    renderOverview();
    return;
  }

  els.overviewView.hidden = true;
  els.collectionView.hidden = false;

  if (state.activeView === "outbox") {
    renderOutboxGrid();
    return;
  }

  const visible = state.allItems.filter(matchesFilter);
  els.itemCountBadge.textContent = `${visible.length} 条`;
  els.cardsGrid.replaceChildren();

  if (visible.length === 0) {
    els.cardsGrid.hidden = true;
    els.emptyState.hidden = false;
    if (state.q.trim() || activeKindFilter()) {
      els.emptyTitle.textContent = "没有匹配的条目";
      els.emptyDesc.textContent = "试试切换左侧分类或清空搜索关键词。";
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
    } else if (item.kind === "file") {
      frag.appendChild(renderFileCard(item));
    } else {
      frag.appendChild(renderTextCard(item));
    }
  }
  els.cardsGrid.appendChild(frag);
}

function setActiveView(nextView) {
  if (!nextView || !Object.hasOwn(VIEW_TITLES, nextView)) return;
  if (nextView === state.activeView) return;
  state.activeView = nextView;
  renderActiveView();
  if (els.mainStage) {
    els.mainStage.scrollTop = 0;
  }
  if (nextView === "outbox") {
    void loadOutbox().catch((err) => showToast(err?.message || "加载发件箱失败"));
  }
}

/* ==========================================================================
   Data Loading & Outbox / Send-to-Phone Operations
   ========================================================================== */

async function loadOutbox() {
  const data = await apiJson("/api/local/outbox");
  state.outboxItems = Array.isArray(data?.items) ? data.items : [];
  renderOutboxList();
  updateSidebarCounts();
  updateOverviewStatusCards();
  if (state.activeView === "outbox") {
    renderActiveView();
  }
  return state.outboxItems;
}

async function cancelOutboxItem(id) {
  try {
    await apiJson(`/api/local/outbox/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    showToast("已撤回并释放云端空间");
    await loadOutbox();
  } catch (err) {
    showToast(err?.message || "撤回失败");
  }
}

async function sendTextOrLinkToPhone(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    showToast("请输入文字或链接");
    return false;
  }
  const data = await apiJson("/api/local/send-to-phone", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: trimmed }),
  });
  showToast(
    data?.item?.kind === "link" ? "已发送链接到手机" : "已发送文字到手机",
  );
  await loadOutbox().catch(() => {});
  return true;
}

async function uploadFilesToPhone(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (files.length === 0) return;
  if (state.sendingFiles) {
    showToast("正在上传其他文件，请稍候");
    return;
  }

  if (!document.querySelector("dialog[open]") && !els.sendDialog.open) {
    openSendDialog();
  }

  state.sendingFiles = true;
  state.sendAbortController = new AbortController();
  els.sendPickFilesBtn.disabled = true;
  setSendAlert("");
  let successCount = 0;

  try {
    for (let i = 0; i < files.length; i += 1) {
      if (state.sendAbortController.signal.aborted) {
        break;
      }
      const file = files[i];
      const fileName =
        file.name && file.name.trim()
          ? file.name.trim()
          : `clipboard-${Date.now()}.png`;

      if (file.size <= 0) {
        showToast(`${fileName} 为空文件，已跳过`);
        continue;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        showToast(`${fileName} 超过 250 MB 上限，已拦截`);
        continue;
      }

      const prefix = files.length > 1 ? `(${i + 1}/${files.length}) ` : "";
      state.sendProgressFloor = 0;
      setSendProgress(true, `正在发送 ${prefix}${fileName}`, 12);
      showToast(`正在发送 ${prefix}${fileName} 到手机…`);

      const qs = new URLSearchParams({
        name: fileName,
        type: file.type || "",
      });
      const res = await fetch(`/api/local/send-to-phone?${qs.toString()}`, {
        method: "POST",
        body: file,
        signal: state.sendAbortController.signal,
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (!res.ok) {
        throw new Error(json?.error || `发送 ${fileName} 失败 (${res.status})`);
      }

      successCount += 1;
      setSendProgress(true, `已发送 ${fileName}`, 100);
    }

    if (successCount > 0) {
      const msg =
        successCount === 1
          ? "已发送到手机，等待手机端取走"
          : `已发送 ${successCount} 个文件到手机`;
      showToast(msg);
      setSendAlert(msg, "success");
      await loadOutbox().catch(() => {});
    }
  } catch (err) {
    if (err?.name === "AbortError") {
      showToast("已取消发送");
      setSendAlert("已取消当前发送任务", "warning");
    } else {
      const msg = err?.message || "发送到手机失败";
      showToast(msg);
      setSendAlert(msg, "danger");
    }
  } finally {
    state.sendingFiles = false;
    state.sendAbortController = null;
    els.sendPickFilesBtn.disabled = false;
    if (els.sendCancelUploadBtn) {
      els.sendCancelUploadBtn.hidden = true;
    }
    setTimeout(() => {
      if (!state.sendingFiles) {
        setSendProgress(false);
      }
    }, 800);
  }
}

function openSendDialog() {
  setSendAlert("");
  els.sendDialog.showModal();
  void loadOutbox().catch((err) => showToast(err?.message || "加载发件箱失败"));
}

async function loadItems() {
  const data = await apiJson("/api/local/items?limit=1000");
  state.allItems = Array.isArray(data.items) ? data.items : [];
  sortItemsInPlace(state.allItems);
  state.syncStatus = data.status || state.syncStatus;
  if (data.dropDir) state.dropDir = data.dropDir;
  if (state.health) {
    state.health.itemCount = Math.max(
      Number(state.health.itemCount || 0),
      state.allItems.length,
    );
  }
  updateSyncIndicator();
  renderActiveView();
}

function upsertLocalItem(item) {
  if (!item || !item.id) return;
  const idx = state.allItems.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    state.allItems[idx] = item;
  } else {
    state.allItems.unshift(item);
    if (state.health && typeof state.health.itemCount === "number") {
      state.health.itemCount += 1;
    }
  }
  state.coverVersions.set(item.id, Date.now());
  sortItemsInPlace(state.allItems);
  updateOverviewStatusCards();
  renderActiveView();
}

function removeLocalItem(id) {
  const before = state.allItems.length;
  state.allItems = state.allItems.filter((x) => x.id !== id);
  if (state.allItems.length !== before) {
    if (state.health && typeof state.health.itemCount === "number") {
      state.health.itemCount = Math.max(0, state.health.itemCount - 1);
    }
    updateOverviewStatusCards();
    renderActiveView();
  }
}

async function handleOpenDropDir() {
  try {
    await apiJson("/api/local/open-drop-dir", { method: "POST" });
  } catch (err) {
    showToast(err.message || "无法打开桌面文件夹");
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
    if (wasDisconnected && state.allItems.length > 0) {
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

  eventSource.addEventListener("outbox:updated", () => {
    void loadOutbox().catch(() => {});
  });

  eventSource.addEventListener("outbox:progress", (evt) => {
    try {
      const p = JSON.parse(evt.data);
      if (!els.sendProgressBox.hidden && typeof p?.percent === "number") {
        const name = p.fileName ? `${p.fileName} · ` : "";
        setSendProgress(true, `正在上传 ${name}${p.percent}%`, p.percent);
      }
    } catch {
      // ignore malformed SSE payload
    }
  });
}

async function triggerSyncNow() {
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
    await Promise.all([loadHealth(), loadItems()]);
  } catch (err) {
    showToast(err.message || "立即同步失败");
  } finally {
    els.syncNowBtn.disabled = false;
  }
}

function bindEvents() {
  // Left Sidebar View Navigation
  els.sidebarNav.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".nav-item[data-view]");
    if (!btn) return;
    setActiveView(btn.dataset.view);
  });

  // Titlebar & Settings appearance controls
  els.themeToggleBtn?.addEventListener("click", toggleThemeQuick);
  els.fontCycleBtn?.addEventListener("click", cycleFontScale);

  els.themeModeGroup?.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".segmented-btn[data-theme-mode]");
    if (!btn) return;
    applyThemeMode(btn.dataset.themeMode, { persist: true, announce: true });
  });

  els.fontScaleGroup?.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".segmented-btn[data-font-scale]");
    if (!btn) return;
    applyFontScale(btn.dataset.fontScale, { persist: true, announce: true });
  });

  // Search box with debounce + Esc quick clear/blur + global keyboard shortcuts
  els.searchInput.addEventListener("input", () => {
    state.q = els.searchInput.value;
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      if (state.q.trim() && state.activeView === "overview") {
        state.activeView = "all";
      }
      renderActiveView();
    }, 140);
  });

  els.searchInput.addEventListener("keydown", (evt) => {
    if (evt.key === "Escape") {
      if (els.searchInput.value) {
        els.searchInput.value = "";
        state.q = "";
        renderActiveView();
      } else {
        els.searchInput.blur();
      }
    }
  });

  document.addEventListener("keydown", (evt) => {
    const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
    const activeTag = document.activeElement?.tagName?.toLowerCase();
    const isTyping =
      activeTag === "input" ||
      activeTag === "textarea" ||
      activeTag === "select" ||
      document.activeElement?.isContentEditable;

    // Ctrl+Shift+L -> quick theme toggle
    if ((evt.ctrlKey || evt.metaKey) && evt.shiftKey && evt.key.toLowerCase() === "l") {
      evt.preventDefault();
      toggleThemeQuick();
      return;
    }

    // Ctrl + = / - / 0 -> adjust font scale
    if ((evt.ctrlKey || evt.metaKey) && !evt.altKey && !evt.shiftKey) {
      if (evt.key === "=" || evt.key === "+") {
        evt.preventDefault();
        stepFontScale(1);
        return;
      }
      if (evt.key === "-") {
        evt.preventDefault();
        stepFontScale(-1);
        return;
      }
      if (evt.key === "0") {
        evt.preventDefault();
        applyFontScale("default", { persist: true, announce: true });
        return;
      }
      if (evt.key.toLowerCase() === "k" && !hasOpenDialog) {
        evt.preventDefault();
        els.searchInput.focus();
        els.searchInput.select();
        return;
      }
    }

    // Alt+1..8 -> switch sidebar views
    if (evt.altKey && !evt.ctrlKey && !evt.metaKey && !evt.shiftKey && !hasOpenDialog) {
      const idx = Number(evt.key) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < VIEW_ORDER.length) {
        evt.preventDefault();
        setActiveView(VIEW_ORDER[idx]);
        return;
      }
    }

    // `/` -> focus search box
    if (
      evt.key === "/" &&
      !isTyping &&
      !evt.ctrlKey &&
      !evt.metaKey &&
      !evt.altKey &&
      !hasOpenDialog
    ) {
      evt.preventDefault();
      els.searchInput.focus();
    }
  });

  // Primary Actions (Topbar, Sidebar, Overview)
  els.syncNowBtn.addEventListener("click", () => void triggerSyncNow());
  els.syncStatusPill.addEventListener("click", () => {
    if (!isCloudConfigured()) {
      void openSettingsDialog();
    } else {
      void triggerSyncNow();
    }
  });

  els.openDropDirBtn.addEventListener("click", () => void handleOpenDropDir());
  els.statusDropDirCard.addEventListener("click", () => void handleOpenDropDir());
  els.statusCloudCard.addEventListener("click", () => void openSettingsDialog());
  els.statusLoopbackCard.addEventListener("click", () => setActiveView("all"));
  els.recentViewAllBtn.addEventListener("click", () => setActiveView("all"));

  els.pairQrBtn.addEventListener("click", openPairDialog);
  els.heroPairBtn.addEventListener("click", openPairDialog);
  els.recentPairBtn.addEventListener("click", openPairDialog);

  els.sendToPhoneBtn.addEventListener("click", openSendDialog);
  els.heroSendBtn.addEventListener("click", openSendDialog);

  els.settingsBtn.addEventListener("click", () => void openSettingsDialog());
  els.openSettingsFromBannerBtn.addEventListener("click", () =>
    void openSettingsDialog(),
  );

  // Send-to-phone dialog
  enableClosedByFallback(els.sendDialog);
  els.closeSendBtn.addEventListener("click", () => els.sendDialog.close());
  els.sendDialog.addEventListener("close", () => {
    els.sendComposer?.classList.remove("is-dragover");
  });
  els.sendCancelUploadBtn?.addEventListener("click", () => {
    state.sendAbortController?.abort();
  });
  els.refreshOutboxBtn.addEventListener("click", () => {
    void loadOutbox().catch((err) => showToast(err?.message || "刷新发件箱失败"));
  });
  els.sendTextBtn.addEventListener("click", async () => {
    setSendAlert("");
    els.sendTextBtn.disabled = true;
    try {
      const sent = await sendTextOrLinkToPhone(els.sendTextInput.value);
      if (sent) {
        els.sendTextInput.value = "";
      }
    } catch (err) {
      const msg = err?.message || "发送失败";
      showToast(msg);
      setSendAlert(msg, "danger");
    } finally {
      els.sendTextBtn.disabled = false;
    }
  });
  els.sendTextInput.addEventListener("keydown", (evt) => {
    if ((evt.ctrlKey || evt.metaKey) && evt.key === "Enter") {
      evt.preventDefault();
      els.sendTextBtn.click();
    }
  });
  els.sendPickFilesBtn.addEventListener("click", () => {
    els.sendFileInput.value = "";
    els.sendFileInput.click();
  });
  els.sendFileInput.addEventListener("change", () => {
    const files = els.sendFileInput.files;
    if (files && files.length > 0) {
      void uploadFilesToPhone(files);
    }
  });

  // Whole-window + Send-dialog drag-and-drop -> send to phone
  let dragDepth = 0;
  let sendDragDepth = 0;
  const hasDragFiles = (evt) =>
    Array.from(evt.dataTransfer?.types || []).includes("Files");

  els.sendDialog.addEventListener("dragenter", (evt) => {
    if (!hasDragFiles(evt)) return;
    evt.preventDefault();
    evt.stopPropagation();
    sendDragDepth += 1;
    els.sendComposer?.classList.add("is-dragover");
  });
  els.sendDialog.addEventListener("dragover", (evt) => {
    if (!hasDragFiles(evt)) return;
    evt.preventDefault();
    evt.stopPropagation();
    if (evt.dataTransfer) {
      evt.dataTransfer.dropEffect = "copy";
    }
    els.sendComposer?.classList.add("is-dragover");
  });
  els.sendDialog.addEventListener("dragleave", (evt) => {
    if (!hasDragFiles(evt) && sendDragDepth === 0) return;
    evt.stopPropagation();
    sendDragDepth = Math.max(0, sendDragDepth - 1);
    if (sendDragDepth === 0) {
      els.sendComposer?.classList.remove("is-dragover");
    }
  });
  els.sendDialog.addEventListener("drop", (evt) => {
    if (!hasDragFiles(evt)) return;
    evt.preventDefault();
    evt.stopPropagation();
    sendDragDepth = 0;
    els.sendComposer?.classList.remove("is-dragover");
    const files = Array.from(evt.dataTransfer?.files || []);
    if (files.length > 0) {
      void uploadFilesToPhone(files);
    }
  });

  window.addEventListener("dragenter", (evt) => {
    if (!hasDragFiles(evt)) return;
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog) return;
    evt.preventDefault();
    dragDepth += 1;
    els.dropOverlay.hidden = false;
  });
  window.addEventListener("dragover", (evt) => {
    if (!hasDragFiles(evt)) return;
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog) return;
    evt.preventDefault();
    if (evt.dataTransfer) {
      evt.dataTransfer.dropEffect = "copy";
    }
  });
  window.addEventListener("dragleave", (evt) => {
    if (!hasDragFiles(evt) && dragDepth === 0) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      els.dropOverlay.hidden = true;
    }
  });
  window.addEventListener("drop", (evt) => {
    if (!hasDragFiles(evt)) return;
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog) return;
    evt.preventDefault();
    dragDepth = 0;
    els.dropOverlay.hidden = true;
    const files = Array.from(evt.dataTransfer?.files || []);
    if (files.length > 0) {
      void uploadFilesToPhone(files);
    }
  });
  const resetDragOverlays = () => {
    dragDepth = 0;
    sendDragDepth = 0;
    els.dropOverlay.hidden = true;
    els.sendComposer?.classList.remove("is-dragover");
  };
  window.addEventListener("dragend", resetDragOverlays);
  window.addEventListener("blur", resetDragOverlays);

  // Fallback warning if running inside an older Tauri binary with dragDropEnabled=true
  if (typeof window.__TAURI__?.event?.listen === "function") {
    void window.__TAURI__.event
      .listen("tauri://drag-drop", () => {
        const msg =
          "当前桌面端安装包未开启拖拽直传，请先更新桌面端新版或点击「选择文件」上传";
        showToast(msg);
        if (els.sendDialog.open) {
          setSendAlert(msg, "warning");
        }
      })
      .catch(() => {});
  }

  // Global Ctrl+V paste -> send image/file or text directly to phone
  document.addEventListener("paste", (evt) => {
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog && openDialog !== els.sendDialog) {
      return;
    }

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
      void uploadFilesToPhone(pastedFiles);
      return;
    }

    const active = document.activeElement;
    const tag = active?.tagName?.toLowerCase();
    if (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      active?.isContentEditable
    ) {
      return;
    }

    const pastedText = dt.getData("text/plain");
    if (pastedText && pastedText.trim()) {
      evt.preventDefault();
      void sendTextOrLinkToPhone(pastedText).catch((err) =>
        showToast(err?.message || "发送剪贴板内容失败"),
      );
    }
  });

  // Pairing dialog
  enableClosedByFallback(els.pairDialog);
  els.closePairBtn.addEventListener("click", () => els.pairDialog.close());
  els.pairDialog.addEventListener("close", () => {
    stopPairCountdown();
    state.pairData = null;
    els.pairQrContainer.replaceChildren();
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
  els.checkDesktopUpdateBtn?.addEventListener("click", async () => {
    els.checkDesktopUpdateBtn.disabled = true;
    if (els.openDesktopReleaseLink) {
      els.openDesktopReleaseLink.hidden = true;
    }
    if (els.settingsUpdateHint) {
      els.settingsUpdateHint.textContent = "正在检查 GitHub 最新版本…";
    }
    try {
      const data = await apiJson("/api/local/check-update");
      if (!data.ok) {
        if (els.settingsUpdateHint) {
          els.settingsUpdateHint.textContent = data.error || "检查更新失败，请确认网络畅通";
        }
        return;
      }
      if (data.hasUpdate) {
        if (els.settingsUpdateHint) {
          els.settingsUpdateHint.textContent = `发现新版 v${data.latestVersion}（当前 v${data.currentVersion}）`;
        }
        if (els.openDesktopReleaseLink) {
          els.openDesktopReleaseLink.href =
            data.installerUrl || data.releaseUrl || "https://github.com/Daryl-J/phone-pc-drop/releases/latest";
          els.openDesktopReleaseLink.textContent = data.installerUrl ? "下载新版安装包" : "前往发布页";
          els.openDesktopReleaseLink.hidden = false;
        }
        showToast(`发现桌面端新版 v${data.latestVersion}`);
      } else {
        if (els.settingsUpdateHint) {
          els.settingsUpdateHint.textContent = `当前已是最新版本 v${data.currentVersion}`;
        }
        showToast(`当前已是最新版本 v${data.currentVersion}`);
      }
    } catch (err) {
      if (els.settingsUpdateHint) {
        els.settingsUpdateHint.textContent = err?.message || "检查更新失败";
      }
    } finally {
      els.checkDesktopUpdateBtn.disabled = false;
    }
  });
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
      await Promise.all([loadHealth(), loadItems()]);
      void loadOutbox().catch(() => {});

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

    if (
      !file.type.startsWith("image/") &&
      !/\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(file.name)
    ) {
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
  initPreferences();
  initWindowControls();
  bindEvents();
  connectSse();
  renderActiveView();
  try {
    await Promise.all([loadHealth(), loadSettings(), loadItems()]);
    if (isCloudConfigured()) {
      void loadOutbox().catch(() => {});
    }
  } catch (err) {
    showToast(err.message || "加载本地列表失败");
  }
}

void init();
