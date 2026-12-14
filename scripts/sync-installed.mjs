import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEALTH_URL = "http://127.0.0.1:43821/api/local/health";

function parseArgs(argv) {
  const opts = { dir: "", restart: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-restart") {
      opts.restart = false;
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      opts.dir = arg.slice("--dir=".length);
    }
  }
  return opts;
}

function queryWindowsInstallLocation() {
  if (process.platform !== "win32") return "";
  const psScript = [
    "$paths = @(",
    "  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
    ")",
    "foreach ($p in $paths) {",
    "  $hit = Get-ItemProperty $p -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Desktop Drop' } | Select-Object -First 1",
    "  if ($hit -and $hit.InstallLocation) {",
    "    Write-Output ($hit.InstallLocation.Trim().Trim('\"'))",
    "    break",
    "  }",
    "}",
  ].join("\n");

  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out.split(/\r?\n/)[0]?.trim() || "";
  } catch {
    return "";
  }
}

function isValidInstallDir(dir) {
  if (!dir) return false;
  return (
    existsSync(path.join(dir, "desktop-drop.exe")) &&
    existsSync(path.join(dir, "runtime"))
  );
}

function resolveInstallDir(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.DESKTOP_DROP_INSTALL_DIR || "",
    queryWindowsInstallLocation(),
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Desktop Drop")
      : "",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Desktop Drop")
      : "",
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, "Desktop Drop")
      : "",
  ]
    .map((p) => String(p || "").trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);

  for (const candidate of candidates) {
    if (isValidInstallDir(candidate)) {
      return candidate;
    }
  }
  return "";
}

function stopInstalledApp(installDir) {
  if (process.platform !== "win32") return;
  const runtimePrefix = path.join(installDir, "runtime").toLowerCase();
  const psScript = [
    "Get-Process -Name 'desktop-drop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    "$target = $env:DD_RUNTIME_PREFIX",
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | ForEach-Object {",
    "  $cmd = [string]$_.CommandLine",
    "  if ($cmd.ToLowerInvariant().Contains($target)) {",
    "    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
  ].join("\n");

  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        encoding: "utf8",
        timeout: 8000,
        env: { ...process.env, DD_RUNTIME_PREFIX: runtimePrefix },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
  } catch {
    // Ignore if app was not running
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(HEALTH_URL, {
        cache: "no-store",
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // keep polling until daemon binds
    }
    await sleep(250);
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const installDir = resolveInstallDir(opts.dir);
  if (!installDir) {
    console.error(
      "[update:local] 未找到已安装的 Desktop Drop 目录。请先安装 .exe，或通过 --dir <安装路径> 指定。",
    );
    process.exit(1);
  }

  const runtimeDir = path.join(installDir, "runtime");
  const targetDesktop = path.join(runtimeDir, "desktop");
  const targetWorkerDir = path.join(runtimeDir, "worker");

  console.log(`[update:local] 目标安装目录: ${installDir}`);
  stopInstalledApp(installDir);
  await sleep(400);

  rmSync(targetDesktop, { recursive: true, force: true });
  cpSync(path.join(REPO_ROOT, "desktop"), targetDesktop, {
    recursive: true,
    force: true,
  });

  mkdirSync(targetWorkerDir, { recursive: true });
  cpSync(
    path.join(REPO_ROOT, "worker", "parser.js"),
    path.join(targetWorkerDir, "parser.js"),
    { force: true },
  );
  cpSync(
    path.join(REPO_ROOT, "package.json"),
    path.join(runtimeDir, "package.json"),
    { force: true },
  );

  console.log("[update:local] 已同步 desktop/、worker/parser.js 与 package.json（未改动本地数据库与配置）");

  if (!opts.restart) {
    console.log("[update:local] 已跳过重启（--no-restart）");
    return;
  }

  const exePath = path.join(installDir, "desktop-drop.exe");
  const child = spawn(exePath, [], {
    cwd: installDir,
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const health = await waitForHealth(8000);
  if (health?.ok) {
    console.log(
      `[update:local] 重启成功！v${health.version} 运行于 ${HEALTH_URL}（已收 ${health.itemCount} 条，ffmpeg=${health.ffmpegReady ? "就绪" : "未安装"}）`,
    );
  } else {
    console.warn(
      "[update:local] 已重新启动 Desktop Drop，但 8 秒内未收到健康检查响应，请查看 %LOCALAPPDATA%\\DesktopDrop\\logs\\daemon.log。",
    );
    process.exitCode = 1;
  }
}

await main();
