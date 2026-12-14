import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  loadDesktopConfig,
  parseEnvFile,
  saveDesktopSettings,
} from "../desktop/config.js";
import {
  allocateUniquePath,
  assertPathWithin,
  ensureDirs,
  moveToRecycleBin,
  sanitizeFilename,
} from "../desktop/files.js";

test("sanitizeFilename strips Windows illegal chars, control chars, trailing dots/spaces, and limits length", () => {
  assert.equal(
    sanitizeFilename("a<b>c:d/e\\f|g?h*i.mp4"),
    "a_b_c_d_e_f_g_h_i.mp4",
  );
  assert.equal(sanitizeFilename("hello\x00\x1fworld.txt"), "hello__world.txt");
  assert.equal(sanitizeFilename("trailing...   "), "trailing");
  assert.equal(sanitizeFilename("   ...   ", "fallback"), "fallback");

  const longName = `${"x".repeat(180)}.mp4`;
  const sanitizedLong = sanitizeFilename(longName);
  assert.ok(sanitizedLong.length <= 140);
  assert.ok(sanitizedLong.endsWith(".mp4"));
});

test("sanitizeFilename prefixes Windows reserved device names", () => {
  assert.equal(sanitizeFilename("CON.mp4"), "_CON.mp4");
  assert.equal(sanitizeFilename("nul.jpg"), "_nul.jpg");
  assert.equal(sanitizeFilename("PRN"), "_PRN");
  assert.equal(sanitizeFilename("com1.txt"), "_com1.txt");
  assert.equal(sanitizeFilename("LPT9.tar.gz"), "_LPT9.tar.gz");
});

test("allocateUniquePath creates directories and appends (2), (3) without overwriting existing files", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dd-files-"));
  try {
    const targetDir = path.join(tempRoot, "视频");
    const first = allocateUniquePath(targetDir, "demo.mp4");
    assert.equal(first, path.join(targetDir, "demo.mp4"));
    writeFileSync(first, "v1");

    const second = allocateUniquePath(targetDir, "demo.mp4");
    assert.equal(second, path.join(targetDir, "demo (2).mp4"));
    writeFileSync(second, "v2");

    const third = allocateUniquePath(targetDir, "demo.mp4");
    assert.equal(third, path.join(targetDir, "demo (3).mp4"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("assertPathWithin allows nested paths case-insensitively and blocks traversal or sibling prefix bypass", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dd-root-"));
  try {
    const allowedDir = path.join(tempRoot, "DropBox");
    const siblingDir = path.join(tempRoot, "DropBoxSecret");
    ensureDirs([allowedDir, siblingDir]);

    const validNested = path.join(allowedDir, "视频", "clip.mp4");
    assert.equal(
      assertPathWithin(validNested, [allowedDir]),
      path.resolve(validNested),
    );

    const upperCaseVariant = validNested.toUpperCase();
    assert.equal(
      assertPathWithin(upperCaseVariant, [allowedDir.toLowerCase()]),
      path.resolve(upperCaseVariant),
    );

    const traversal = path.join(
      allowedDir,
      "..",
      "..",
      "Windows",
      "System32",
      "cmd.exe",
    );
    assert.throws(() => assertPathWithin(traversal, [allowedDir]), /outside|escape|allowed/i);

    const siblingTarget = path.join(siblingDir, "secret.txt");
    assert.throws(() => assertPathWithin(siblingTarget, [allowedDir]), /outside|escape|allowed/i);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("moveToRecycleBin enforces allowedRoots, skips missing files, and passes path via env without shell interpolation", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dd-trash-"));
  try {
    const allowedDir = path.join(tempRoot, "allowed");
    const outsideDir = path.join(tempRoot, "outside");
    ensureDirs([allowedDir, outsideDir]);

    const outsideFile = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "nope");
    await assert.rejects(
      () => moveToRecycleBin(outsideFile, [allowedDir]),
      /outside|escape|allowed/i,
    );

    const missingFile = path.join(allowedDir, "missing.mp4");
    let called = false;
    await moveToRecycleBin(missingFile, [allowedDir], {
      execFileImpl: async () => {
        called = true;
      },
    });
    assert.equal(called, false);

    const dangerousNameFile = path.join(allowedDir, "a & calc.exe.mp4");
    writeFileSync(dangerousNameFile, "dummy");
    let captured = null;
    await moveToRecycleBin(dangerousNameFile, [allowedDir], {
      execFileImpl: async (cmd, args, opts) => {
        captured = { cmd, args, opts };
      },
    });
    assert.ok(captured);
    assert.equal(captured.cmd, "powershell.exe");
    assert.equal(captured.opts.env.DROP_TARGET_FILE, path.resolve(dangerousNameFile));
    assert.ok(!captured.args.join(" ").includes("a & calc.exe.mp4"));
    assert.ok(captured.args.join(" ").includes("$env:DROP_TARGET_FILE"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("parseEnvFile and loadDesktopConfig handle UTF-8 BOM, quotes, comments, and priority order", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dd-cfg-"));
  const prevApiUrl = process.env.DROP_API_URL;
  const prevToken = process.env.DROP_API_TOKEN;
  try {
    const envPath = path.join(tempRoot, ".env.local");
    writeFileSync(
      envPath,
      "\uFEFF# comment\n\nDROP_API_URL=\"https://from-file.example.com/\"\nDROP_API_TOKEN='file-token'\nDESKTOP_PORT=45000\nDESKTOP_DROP_DIR=\n",
      "utf8",
    );

    const parsed = parseEnvFile(envPath);
    assert.equal(parsed.DROP_API_URL, "https://from-file.example.com/");
    assert.equal(parsed.DROP_API_TOKEN, "file-token");
    assert.equal(parsed.DESKTOP_PORT, "45000");

    delete process.env.DROP_API_URL;
    process.env.DROP_API_TOKEN = "env-token";

    const isolatedDataDir = path.join(tempRoot, "IsolatedData");
    const cfgFromEnvAndFile = loadDesktopConfig({ envPath, dataDir: isolatedDataDir });
    assert.equal(cfgFromEnvAndFile.apiUrl, "https://from-file.example.com");
    assert.equal(cfgFromEnvAndFile.apiToken, "env-token");
    assert.equal(cfgFromEnvAndFile.port, 45000);
    assert.ok(cfgFromEnvAndFile.dropDir.endsWith(path.join("Desktop", "手机直传")));
    assert.equal(cfgFromEnvAndFile.videosDir, path.join(cfgFromEnvAndFile.dropDir, "视频"));
    assert.equal(cfgFromEnvAndFile.imagesDir, path.join(cfgFromEnvAndFile.dropDir, "图片"));

    const customDrop = path.join(tempRoot, "CustomDrop");
    const customData = path.join(tempRoot, "CustomData");
    const cfgOverrides = loadDesktopConfig({
      envPath,
      apiToken: "override-token",
      dropDir: customDrop,
      dataDir: customData,
      port: 43999,
      pollIntervalMs: 2500,
    });
    assert.equal(cfgOverrides.apiToken, "override-token");
    assert.equal(cfgOverrides.dropDir, path.resolve(customDrop));
    assert.equal(cfgOverrides.videosDir, path.join(path.resolve(customDrop), "视频"));
    assert.equal(cfgOverrides.imagesDir, path.join(path.resolve(customDrop), "图片"));
    assert.equal(cfgOverrides.dbPath, path.join(path.resolve(customData), "drop.db"));
    assert.equal(cfgOverrides.port, 43999);
    assert.equal(cfgOverrides.pollIntervalMs, 2500);

    // Explicit port: 0 (ephemeral test port) must be preserved, while out-of-range/blank fall back to 43821
    assert.equal(loadDesktopConfig({ envPath, dataDir: isolatedDataDir, port: 0 }).port, 0);
    assert.equal(loadDesktopConfig({ envPath, dataDir: isolatedDataDir, port: 65535 }).port, 65535);
    assert.equal(loadDesktopConfig({ envPath, dataDir: isolatedDataDir, port: -1 }).port, 43821);
    assert.equal(loadDesktopConfig({ envPath, dataDir: isolatedDataDir, port: 65536 }).port, 43821);
    assert.equal(loadDesktopConfig({ envPath, dataDir: isolatedDataDir, port: "   " }).port, 43821);
    assert.equal(loadDesktopConfig({ envPath, port: false }).port, 43821);
  } finally {
    if (prevApiUrl === undefined) delete process.env.DROP_API_URL;
    else process.env.DROP_API_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.DROP_API_TOKEN;
    else process.env.DROP_API_TOKEN = prevToken;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("saveDesktopSettings persists atomically and loadDesktopConfig applies precedence overrides > process.env > settings.json > .env.local > defaults", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "dd-settings-"));
  const prevApiUrl = process.env.DROP_API_URL;
  const prevToken = process.env.DROP_API_TOKEN;
  const prevDropDir = process.env.DESKTOP_DROP_DIR;
  try {
    delete process.env.DROP_API_URL;
    delete process.env.DROP_API_TOKEN;
    delete process.env.DESKTOP_DROP_DIR;

    const envPath = path.join(tempRoot, ".env.local");
    writeFileSync(
      envPath,
      'DROP_API_URL="https://envfile.example.com/"\nDROP_API_TOKEN="envfile-token"\n',
      "utf8",
    );

    const dataDir = path.join(tempRoot, "AppData");
    const savedDropDir = path.join(tempRoot, "SavedDrop");
    const { settingsPath } = saveDesktopSettings(dataDir, {
      apiUrl: "  https://settings.example.com///  ",
      apiToken: "  settings-token  ",
      dropDir: savedDropDir,
    });
    assert.equal(existsSync(settingsPath), true);
    assert.equal(existsSync(`${settingsPath}.tmp`), false);

    // Partial update preserves existing apiToken & dropDir
    saveDesktopSettings(dataDir, { apiUrl: "https://updated.example.com/" });
    const rawSaved = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(rawSaved.apiUrl, "https://updated.example.com");
    assert.equal(rawSaved.apiToken, "settings-token");
    assert.equal(rawSaved.dropDir, path.resolve(savedDropDir));

    // settings.json beats .env.local
    const fromSettings = loadDesktopConfig({ envPath, dataDir });
    assert.equal(fromSettings.settingsPath, settingsPath);
    assert.equal(fromSettings.apiUrl, "https://updated.example.com");
    assert.equal(fromSettings.apiToken, "settings-token");
    assert.equal(fromSettings.dropDir, path.resolve(savedDropDir));
    assert.equal(fromSettings.videosDir, path.join(path.resolve(savedDropDir), "视频"));

    // process.env beats settings.json
    process.env.DROP_API_TOKEN = "proc-token";
    const fromProcEnv = loadDesktopConfig({ envPath, dataDir });
    assert.equal(fromProcEnv.apiToken, "proc-token");
    assert.equal(fromProcEnv.apiUrl, "https://updated.example.com");

    // overrides beats process.env
    const fromOverrides = loadDesktopConfig({
      envPath,
      dataDir,
      apiToken: "override-tok",
    });
    assert.equal(fromOverrides.apiToken, "override-tok");
  } finally {
    if (prevApiUrl === undefined) delete process.env.DROP_API_URL;
    else process.env.DROP_API_URL = prevApiUrl;
    if (prevToken === undefined) delete process.env.DROP_API_TOKEN;
    else process.env.DROP_API_TOKEN = prevToken;
    if (prevDropDir === undefined) delete process.env.DESKTOP_DROP_DIR;
    else process.env.DESKTOP_DROP_DIR = prevDropDir;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
