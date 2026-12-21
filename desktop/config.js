import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_API_URL = "";
const DEFAULT_PORT = 43821;
const DEFAULT_POLL_INTERVAL_MS = 5000;

/**
 * Parses a dotenv-style file into a key/value map.
 * Supports UTF-8 BOM, blank lines, `#` comments, optional `export `, and single/double quotes.
 *
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
export function parseEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return {};
  }

  let raw = readFileSync(filePath, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }

  /** @type {Record<string, string>} */
  const env = {};

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const body = trimmed.startsWith("export ")
      ? trimmed.slice(7).trimStart()
      : trimmed;
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }

    const key = body.slice(0, eqIdx).trim();
    if (!key) {
      continue;
    }

    let val = body.slice(eqIdx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }

    env[key] = val;
  }

  return env;
}

function parseSettingsFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return {};
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore corrupted settings.json so desktop still boots
  }
  return {};
}

/**
 * Atomically persists Desktop Drop UI settings into `<dataDir>/settings.json`.
 * Only updates fields present in `patch` (`apiUrl`, `apiToken`, `dropDir`).
 *
 * @param {string} dataDir
 * @param {{ apiUrl?: string, apiToken?: string, dropDir?: string }} [patch]
 */
export function saveDesktopSettings(dataDir, patch = {}) {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new Error("dataDir is required");
  }
  const resolvedDataDir = path.resolve(dataDir);
  mkdirSync(resolvedDataDir, { recursive: true });
  const settingsPath = path.join(resolvedDataDir, "settings.json");

  const next = { ...parseSettingsFile(settingsPath) };

  if (
    Object.hasOwn(patch, "apiUrl") &&
    patch.apiUrl !== undefined &&
    patch.apiUrl !== null
  ) {
    next.apiUrl = String(patch.apiUrl).trim().replace(/\/+$/, "");
  }
  if (
    Object.hasOwn(patch, "apiToken") &&
    patch.apiToken !== undefined &&
    patch.apiToken !== null
  ) {
    next.apiToken = String(patch.apiToken).trim();
  }
  if (
    Object.hasOwn(patch, "dropDir") &&
    patch.dropDir !== undefined &&
    patch.dropDir !== null
  ) {
    const trimmedDrop = String(patch.dropDir).trim();
    next.dropDir = trimmedDrop ? path.resolve(trimmedDrop) : "";
  }

  const tmpPath = `${settingsPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmpPath, settingsPath);
  return { settingsPath, settings: next };
}

function pickString(overrideVal, envKey, fileEnv, fallback, settingsVal) {
  if (overrideVal !== undefined && overrideVal !== null) {
    return String(overrideVal);
  }
  const procVal = process.env[envKey];
  if (typeof procVal === "string" && procVal.trim() !== "") {
    return procVal.trim();
  }
  if (typeof settingsVal === "string" && settingsVal.trim() !== "") {
    return settingsVal.trim();
  }
  const fileVal = fileEnv[envKey];
  if (typeof fileVal === "string" && fileVal.trim() !== "") {
    return fileVal.trim();
  }
  return fallback;
}

function resolveRawValue(overrideVal, envKey, fileEnv) {
  if (overrideVal !== undefined && overrideVal !== null) {
    return overrideVal;
  }
  const procVal = process.env[envKey];
  if (typeof procVal === "string" && procVal.trim() !== "") {
    return procVal.trim();
  }
  const fileVal = fileEnv[envKey];
  if (typeof fileVal === "string" && fileVal.trim() !== "") {
    return fileVal.trim();
  }
  return undefined;
}

function parseStrictInt(raw) {
  if (raw === undefined || raw === null || typeof raw === "boolean") {
    return null;
  }
  if (typeof raw === "string" && raw.trim() === "") {
    return null;
  }
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function pickPositiveInt(overrideVal, envKey, fileEnv, fallback) {
  const num = parseStrictInt(resolveRawValue(overrideVal, envKey, fileEnv));
  return num !== null && num > 0 ? num : fallback;
}

function pickPort(overrideVal, envKey, fileEnv, fallback) {
  const num = parseStrictInt(resolveRawValue(overrideVal, envKey, fileEnv));
  return num !== null && num >= 0 && num <= 65535 ? num : fallback;
}

/**
 * Loads Desktop Drop configuration with precedence:
 * `overrides` > `process.env` > `settings.json` > `.env.local` > built-in Windows defaults.
 *
 * @param {Record<string, unknown>} [overrides]
 */
export function loadDesktopConfig(overrides = {}) {
  const envPath = overrides.envPath
    ? path.resolve(String(overrides.envPath))
    : path.resolve(import.meta.dirname, "..", ".env.local");
  const fileEnv = parseEnvFile(envPath);

  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const defaultDataDir = path.join(localAppData, "DesktopDrop");
  const dataDir = path.resolve(
    pickString(overrides.dataDir, "DESKTOP_DATA_DIR", fileEnv, defaultDataDir),
  );
  const settingsPath = path.resolve(
    overrides.settingsPath !== undefined
      ? String(overrides.settingsPath)
      : path.join(dataDir, "settings.json"),
  );
  const settings = parseSettingsFile(settingsPath);

  const apiUrl = pickString(
    overrides.apiUrl,
    "DROP_API_URL",
    fileEnv,
    DEFAULT_API_URL,
    settings.apiUrl,
  )
    .trim()
    .replace(/\/+$/, "");

  const apiToken = pickString(
    overrides.apiToken,
    "DROP_API_TOKEN",
    fileEnv,
    "",
    settings.apiToken,
  ).trim();

  const defaultDropDir = path.join(os.homedir(), "Desktop", "手机直传");
  const dropDir = path.resolve(
    pickString(
      overrides.dropDir,
      "DESKTOP_DROP_DIR",
      fileEnv,
      defaultDropDir,
      settings.dropDir,
    ),
  );
  const videosDir = path.resolve(
    overrides.videosDir !== undefined
      ? String(overrides.videosDir)
      : path.join(dropDir, "视频"),
  );
  const imagesDir = path.resolve(
    overrides.imagesDir !== undefined
      ? String(overrides.imagesDir)
      : path.join(dropDir, "图片"),
  );
  const filesDir = path.resolve(
    overrides.filesDir !== undefined
      ? String(overrides.filesDir)
      : path.join(dropDir, "文件"),
  );

  const dbPath = path.resolve(
    overrides.dbPath !== undefined
      ? String(overrides.dbPath)
      : path.join(dataDir, "drop.db"),
  );
  const coversDir = path.resolve(
    overrides.coversDir !== undefined
      ? String(overrides.coversDir)
      : path.join(dataDir, "covers"),
  );
  const previewsDir = path.resolve(
    overrides.previewsDir !== undefined
      ? String(overrides.previewsDir)
      : path.join(dataDir, "previews"),
  );
  const logsDir = path.resolve(
    overrides.logsDir !== undefined
      ? String(overrides.logsDir)
      : path.join(dataDir, "logs"),
  );

  const port = pickPort(
    overrides.port,
    "DESKTOP_PORT",
    fileEnv,
    DEFAULT_PORT,
  );
  const pollIntervalMs = pickPositiveInt(
    overrides.pollIntervalMs,
    "DESKTOP_POLL_INTERVAL_MS",
    fileEnv,
    DEFAULT_POLL_INTERVAL_MS,
  );

  return {
    apiUrl,
    apiToken,
    dropDir,
    videosDir,
    imagesDir,
    filesDir,
    dataDir,
    settingsPath,
    dbPath,
    coversDir,
    previewsDir,
    logsDir,
    port,
    pollIntervalMs,
  };
}
