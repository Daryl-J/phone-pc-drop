#!/usr/bin/env node
/**
 * Desktop Drop (桌面直传) — Zero-dependency Interactive Cloudflare Setup Wizard.
 *
 * Prompts for Cloudflare Account ID, custom domain, and optional local proxy,
 * generates a 32-byte hex DROP_API_TOKEN, provisions D1 + KV via `cf`, writes
 * `cloudflare.config.ts`, `.env.local`, and external `../.secrets/desktop-drop.env`,
 * applies D1 migrations (`0001_init.sql`, `0002_pairing.sql`), builds the Worker
 * bundle (`scripts/build-cf.mjs`), and deploys via `cf deploy --prebuilt --secrets-file`.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_SECRETS_FILE = path.resolve(PROJECT_ROOT, "..", ".secrets", "desktop-drop.env");
const D1_NAME = "desktop-drop-db";
const KV_NAME = "desktop-drop-kv";
const WORKER_COMPAT_DATE = "2026-12-13";

function printHelp() {
  console.log(`
Desktop Drop Cloudflare Setup Wizard (零绑卡一键部署向导)

Usage:
  node scripts/setup.mjs [options]

Options:
  --dry-run                Preview commands & generated config without modifying files or cloud resources
  --account-id <id>        Cloudflare Account ID (32-char hex)
  --domain <host>          Custom domain for Worker & PWA (e.g. drop.example.com)
  --proxy <url>            Optional local HTTP/HTTPS proxy for cf CLI (e.g. http://127.0.0.1:7890)
  --secrets-file <path>    External path for DROP_API_TOKEN secrets file
                           (default: ${DEFAULT_SECRETS_FILE})
  --yes                    Accept defaults / overwrite confirmations non-interactively
  -h, --help               Show this help message
`.trim());
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    help: false,
    yes: false,
    accountId: "",
    domain: "",
    proxy: "",
    secretsFile: "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--yes" || arg === "-y") {
      opts.yes = true;
    } else if (arg === "--account-id" && argv[i + 1]) {
      opts.accountId = argv[++i].trim();
    } else if (arg.startsWith("--account-id=")) {
      opts.accountId = arg.slice("--account-id=".length).trim();
    } else if (arg === "--domain" && argv[i + 1]) {
      opts.domain = argv[++i].trim();
    } else if (arg.startsWith("--domain=")) {
      opts.domain = arg.slice("--domain=".length).trim();
    } else if (arg === "--proxy" && argv[i + 1]) {
      opts.proxy = argv[++i].trim();
    } else if (arg.startsWith("--proxy=")) {
      opts.proxy = arg.slice("--proxy=".length).trim();
    } else if (arg === "--secrets-file" && argv[i + 1]) {
      opts.secretsFile = argv[++i].trim();
    } else if (arg.startsWith("--secrets-file=")) {
      opts.secretsFile = arg.slice("--secrets-file=".length).trim();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function normalizeDomain(raw) {
  let trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      trimmed = new URL(trimmed).hostname;
    } catch {
      return "";
    }
  } else {
    trimmed = trimmed.split("/")[0];
  }
  trimmed = trimmed.toLowerCase().replace(/\.+$/, "");
  if (!trimmed || /\s/.test(trimmed) || !trimmed.includes(".")) {
    return "";
  }
  return trimmed;
}

function normalizeProxyUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Proxy URL must start with http:// or https://");
  }
  return parsed.origin;
}

function buildChildEnv({ proxyUrl = "", accountId = "" } = {}) {
  const env = { ...process.env };
  if (accountId) {
    env.CLOUDFLARE_ACCOUNT_ID = accountId;
  }
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.NODE_USE_ENV_PROXY = "1";
    env.NO_PROXY = "127.0.0.1,localhost,::1";
  }
  return env;
}

function runCommand(cmd, args, { env, capture = true, dryRunLabel = "" } = {}) {
  const isWin = process.platform === "win32";
  if (dryRunLabel) {
    console.log(`$ ${cmd} ${args.join(" ")}`);
  }
  const useCmdShim = isWin && cmd === "cf";
  const bin = useCmdShim ? process.env.ComSpec || "cmd.exe" : cmd;
  const finalArgs = useCmdShim ? ["/d", "/c", "cf.cmd", ...args] : args;
  const result = spawnSync(bin, finalArgs, {
    cwd: PROJECT_ROOT,
    env,
    encoding: "utf8",
    shell: false,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  return result;
}

function tryParseJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const idx =
      start === -1 ? arrStart : arrStart === -1 ? start : Math.min(start, arrStart);
    if (idx > 0) {
      try {
        return JSON.parse(trimmed.slice(idx));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function detectCfAccountId(env) {
  const fromEnv = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (fromEnv) return fromEnv;
  const res = runCommand("cf", ["auth", "whoami"], { env, capture: true });
  if (res.status !== 0) return "";
  const parsed = tryParseJson(res.stdout);
  if (parsed && typeof parsed === "object") {
    const id =
      parsed.accountId ||
      parsed.account_id ||
      parsed.account?.id ||
      (Array.isArray(parsed.accounts) ? parsed.accounts[0]?.id : "");
    if (typeof id === "string" && id.trim()) {
      return id.trim();
    }
  }
  const match = String(res.stdout || "").match(/\b([0-9a-f]{32})\b/i);
  return match ? match[1] : "";
}

function renderCloudflareConfig({ accountId, domain, d1Id, kvId }) {
  return `export default {
  accountId: ${JSON.stringify(accountId)},
  worker: {
    name: "desktop-drop",
    compatibilityDate: ${JSON.stringify(WORKER_COMPAT_DATE)},
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./worker/index.js",
    domains: [${JSON.stringify(domain)}],
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "none",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      DROP_DB: {
        type: "d1",
        name: ${JSON.stringify(D1_NAME)},
        id: ${JSON.stringify(d1Id)},
      },
      DROP_KV: {
        type: "kv",
        id: ${JSON.stringify(kvId)},
      },
      ASSETS: {
        type: "assets",
      },
    },
  },
};
`;
}

function renderEnvLocal({ domain, token }) {
  return `DROP_API_URL=https://${domain}
DROP_API_TOKEN=${token}
DESKTOP_DROP_DIR=
DESKTOP_DATA_DIR=
DESKTOP_PORT=43821
`;
}

function renderSecretsFile({ token }) {
  return `DROP_API_TOKEN=${token}\n`;
}

function readExistingTokenFromEnv(envPath) {
  if (!existsSync(envPath)) return "";
  try {
    const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const m = line.trim().match(/^DROP_API_TOKEN\s*=\s*(.+)$/);
      if (m) {
        return m[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    return "";
  }
  return "";
}

async function promptText(rl, label, defaultVal = "") {
  const suffix = defaultVal ? ` [${defaultVal}]` : "";
  const answer = await rl.question(`${label}${suffix}: `);
  const trimmed = answer.trim();
  return trimmed || defaultVal;
}

async function promptConfirm(rl, label, defaultYes = false) {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const answer = (await rl.question(`${label} ${hint}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === "y" || answer === "yes";
}

function ensureCfInstalled(env) {
  const res = runCommand("cf", ["--version"], { env, capture: true });
  return res.status === 0;
}

function ensureMigrationFilesPresent() {
  const required = ["0001_init.sql", "0002_pairing.sql"];
  for (const name of required) {
    const full = path.join(PROJECT_ROOT, "migrations", name);
    if (!existsSync(full)) {
      throw new Error(`Missing required migration file: ${full}`);
    }
  }
}

function provisionD1(env, { dryRun }) {
  if (dryRun) {
    const res = runCommand("cf", ["d1", "create", "--name", D1_NAME, "--dry-run"], {
      env,
      capture: true,
      dryRunLabel: "d1",
    });
    if (res.status === 0 && res.stdout) {
      console.log(res.stdout.trim());
    }
    return "YOUR_D1_DATABASE_ID";
  }

  console.log(`\n[1/4] Creating D1 database "${D1_NAME}"...`);
  const createRes = runCommand("cf", ["d1", "create", "--name", D1_NAME], {
    env,
    capture: true,
  });
  if (createRes.status === 0) {
    const data = tryParseJson(createRes.stdout);
    const id = data?.uuid || data?.id || data?.result?.uuid || data?.result?.id;
    if (id) {
      console.log(`  ✔ Created D1 "${D1_NAME}" (${id})`);
      return String(id);
    }
  }

  console.log(`  ℹ Attempting to look up existing D1 database "${D1_NAME}"...`);
  const listRes = runCommand("cf", ["d1", "list", "--name", D1_NAME], {
    env,
    capture: true,
  });
  if (listRes.status === 0) {
    const rows = tryParseJson(listRes.stdout);
    const arr = Array.isArray(rows) ? rows : rows?.result || [];
    const match = arr.find((db) => db?.name === D1_NAME) || arr[0];
    const id = match?.uuid || match?.id;
    if (id) {
      console.log(`  ✔ Reusing existing D1 "${D1_NAME}" (${id})`);
      return String(id);
    }
  }

  const errDetail = (createRes.stderr || createRes.stdout || "").trim();
  throw new Error(`Failed to create or locate D1 "${D1_NAME}": ${errDetail}`);
}

function provisionKv(env, { dryRun }) {
  if (dryRun) {
    const res = runCommand(
      "cf",
      ["kv", "namespaces", "create", "--title", KV_NAME, "--dry-run"],
      { env, capture: true, dryRunLabel: "kv" },
    );
    if (res.status === 0 && res.stdout) {
      console.log(res.stdout.trim());
    }
    return "YOUR_KV_NAMESPACE_ID";
  }

  console.log(`[2/4] Creating KV namespace "${KV_NAME}"...`);
  const createRes = runCommand(
    "cf",
    ["kv", "namespaces", "create", "--title", KV_NAME],
    { env, capture: true },
  );
  if (createRes.status === 0) {
    const data = tryParseJson(createRes.stdout);
    const id = data?.id || data?.result?.id;
    if (id) {
      console.log(`  ✔ Created KV "${KV_NAME}" (${id})`);
      return String(id);
    }
  }

  console.log(`  ℹ Attempting to look up existing KV namespace "${KV_NAME}"...`);
  const listRes = runCommand("cf", ["kv", "namespaces", "list", "--per-page", "100"], {
    env,
    capture: true,
  });
  if (listRes.status === 0) {
    const rows = tryParseJson(listRes.stdout);
    const arr = Array.isArray(rows) ? rows : rows?.result || [];
    const match = arr.find((ns) => ns?.title === KV_NAME);
    if (match?.id) {
      console.log(`  ✔ Reusing existing KV "${KV_NAME}" (${match.id})`);
      return String(match.id);
    }
  }

  const errDetail = (createRes.stderr || createRes.stdout || "").trim();
  throw new Error(`Failed to create or locate KV "${KV_NAME}": ${errDetail}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  ensureMigrationFilesPresent();

  console.log("====================================================");
  console.log("  桌面直传 Desktop Drop · Cloudflare 一键部署向导");
  console.log("====================================================\n");

  const hasTerminal = process.stdin.isTTY && process.stdout.isTTY;
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const baseEnv = buildChildEnv({});
    const hasCf = ensureCfInstalled(baseEnv);
    if (!hasCf) {
      console.log(
        "⚠ 未检测到 Cloudflare `cf` CLI。请先安装并登录：\n" +
          "   npm install --global cf\n" +
          "   cf auth login\n",
      );
      if (!opts.dryRun) {
        if (hasTerminal) {
          const fallbackDry = await promptConfirm(
            rl,
            "是否以 --dry-run 预览模式继续生成配置清单？",
            true,
          );
          if (!fallbackDry) process.exit(1);
          opts.dryRun = true;
        } else {
          process.exit(1);
        }
      }
    }

    let accountId = opts.accountId;
    if (!accountId) {
      const detectedAccountId = hasCf ? detectCfAccountId(baseEnv) : "";
      while (!accountId) {
        accountId = await promptText(
          rl,
          "1) Cloudflare Account ID (32 位十六进制)",
          detectedAccountId,
        );
        if (!accountId && opts.dryRun) {
          accountId = "YOUR_CLOUDFLARE_ACCOUNT_ID";
        }
      }
    }

    let domain = normalizeDomain(opts.domain);
    while (!domain) {
      const rawDomain = await promptText(
        rl,
        "2) 绑定自定义域名 (需已托管在 Cloudflare DNS，如 drop.example.com)",
        opts.dryRun ? "drop.example.com" : "",
      );
      domain = normalizeDomain(rawDomain);
      if (!domain) {
        console.log("   请输入有效的域名（如 drop.example.com）。");
      }
    }

    let proxyUrl = "";
    const rawProxy = opts.proxy || (opts.yes ? "" : await promptText(
      rl,
      "3) 可选本地代理地址 (如 http://127.0.0.1:7890，直接回车跳过)",
      "",
    ));
    if (rawProxy) {
      proxyUrl = normalizeProxyUrl(rawProxy);
    }

    if (!opts.dryRun && !opts.yes && hasTerminal) {
      const executeLive = await promptConfirm(
        rl,
        "立即联网创建 D1/KV、应用迁移并部署 Worker？(选 N 仅做 --dry-run 预览)",
        true,
      );
      if (!executeLive) {
        opts.dryRun = true;
      }
    }

    const secretsFile = path.resolve(opts.secretsFile || DEFAULT_SECRETS_FILE);
    const cfConfigPath = path.join(PROJECT_ROOT, "cloudflare.config.ts");
    const envLocalPath = path.join(PROJECT_ROOT, ".env.local");

    let token = randomBytes(32).toString("hex");
    if (!opts.dryRun && existsSync(envLocalPath) && !opts.yes) {
      const existingToken = readExistingTokenFromEnv(envLocalPath);
      if (existingToken) {
        const reuse = await promptConfirm(
          rl,
          "检测到现有 .env.local，是否沿用其中的 DROP_API_TOKEN？",
          true,
        );
        if (reuse) {
          token = existingToken;
        }
      }
    }

    const cfEnv = buildChildEnv({ proxyUrl, accountId });

    if (opts.dryRun) {
      console.log("\n[dry-run] 以下命令与文件仅为预览，不会修改现有磁盘配置或云端资源：\n");
      const d1Id = hasCf ? provisionD1(cfEnv, { dryRun: true }) : "YOUR_D1_DATABASE_ID";
      const kvId = hasCf ? provisionKv(cfEnv, { dryRun: true }) : "YOUR_KV_NAMESPACE_ID";

      console.log("\n--- 预览 cloudflare.config.ts ---");
      console.log(renderCloudflareConfig({ accountId, domain, d1Id, kvId }));
      console.log(`--- 预览 .env.local ---\n${renderEnvLocal({ domain, token: "<32-byte-random-hex>" })}`);
      console.log(`--- 预览 ${secretsFile} ---\nDROP_API_TOKEN=<32-byte-random-hex>\n`);
      console.log("--- 后续执行命令预览 ---");
      console.log(`$ cf d1 migrations apply ${d1Id} --dir ./migrations`);
      console.log(`$ node scripts/build-cf.mjs`);
      console.log(`$ cf deploy --prebuilt --secrets-file "${secretsFile}"`);
      console.log("\n[dry-run] 预览完成。去掉 --dry-run 即可正式执行部署。");
      return;
    }

    const d1Id = provisionD1(cfEnv, { dryRun: false });
    const kvId = provisionKv(cfEnv, { dryRun: false });

    let writeConfigs = true;
    if ((existsSync(cfConfigPath) || existsSync(envLocalPath)) && !opts.yes && hasTerminal) {
      writeConfigs = await promptConfirm(
        rl,
        "即将写入 cloudflare.config.ts 与 .env.local（会覆盖现有文件），是否继续？",
        true,
      );
    }
    if (!writeConfigs) {
      console.log("已取消写入配置文件。");
      return;
    }

    writeFileSync(cfConfigPath, renderCloudflareConfig({ accountId, domain, d1Id, kvId }), "utf8");
    writeFileSync(envLocalPath, renderEnvLocal({ domain, token }), "utf8");
    mkdirSync(path.dirname(secretsFile), { recursive: true });
    writeFileSync(secretsFile, renderSecretsFile({ token }), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(secretsFile, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits
    }

    console.log(`\n  ✔ Wrote ${path.relative(PROJECT_ROOT, cfConfigPath)}`);
    console.log(`  ✔ Wrote ${path.relative(PROJECT_ROOT, envLocalPath)}`);
    console.log(`  ✔ Wrote external secrets file: ${secretsFile}`);

    console.log("\n[3/4] Applying D1 migrations (0001_init.sql & 0002_pairing.sql)...");
    const migRes = runCommand(
      "cf",
      ["d1", "migrations", "apply", d1Id, "--dir", "./migrations"],
      { env: cfEnv, capture: false },
    );
    if (migRes.status !== 0) {
      throw new Error(`cf d1 migrations apply failed (exit=${migRes.status})`);
    }

    console.log("\n[4/4] Building bundle and deploying Worker + PWA...");
    const buildRes = runCommand(process.execPath, ["scripts/build-cf.mjs"], {
      env: cfEnv,
      capture: false,
    });
    if (buildRes.status !== 0) {
      throw new Error(`scripts/build-cf.mjs failed (exit=${buildRes.status})`);
    }

    const deployRes = runCommand(
      "cf",
      ["deploy", "--prebuilt", "--secrets-file", secretsFile],
      { env: cfEnv, capture: false },
    );
    if (deployRes.status !== 0) {
      throw new Error(`cf deploy failed (exit=${deployRes.status})`);
    }

    console.log("\n====================================================");
    console.log(`  ✔ 部署成功！PWA 发件台地址：https://${domain}`);
    console.log("  下一步：运行 `npm run start:desktop` 启动桌面端并扫码配对手机。");
    console.log("====================================================");
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n[setup] ERROR: ${err?.message || err}`);
  process.exit(1);
});
