import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const projectRoot = path.resolve(import.meta.dirname, "..");
const configUrl = pathToFileURL(path.join(projectRoot, "cloudflare.config.ts")).href;
const { default: cfConfig } = await import(configUrl);

const outputRoot = path.join(projectRoot, ".cloudflare", "output", "v0");
const workerOutDir = path.join(outputRoot, "workers", "default");
const assetsOutDir = path.join(workerOutDir, "assets");
const bundleOutDir = path.join(workerOutDir, "bundle");

rmSync(outputRoot, { recursive: true, force: true });
mkdirSync(assetsOutDir, { recursive: true });
mkdirSync(bundleOutDir, { recursive: true });

// Copy static PWA assets
const publicDir = path.join(projectRoot, "public");
cpSync(publicDir, assetsOutDir, { recursive: true });

// Copy Worker ESM modules and build manifest
const workerSrcDir = path.join(projectRoot, "worker");
const modules = {};

function collectWorkerModules(dir, relPrefix = "") {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const srcPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectWorkerModules(srcPath, relPath);
    } else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) {
      const destPath = path.join(bundleOutDir, relPath);
      mkdirSync(path.dirname(destPath), { recursive: true });
      cpSync(srcPath, destPath);
      modules[relPath] = { type: "esm" };
    }
  }
}

collectWorkerModules(workerSrcDir);

const { entrypoint, ...workerConfigWithoutEntrypoint } = cfConfig.worker;
const mainModule = path
  .relative(workerSrcDir, path.resolve(projectRoot, entrypoint || "./worker/index.js"))
  .replace(/\\/g, "/");

if (!modules[mainModule]) {
  throw new Error(`Worker main module not found in worker/: ${mainModule}`);
}

writeFileSync(
  path.join(outputRoot, "config.json"),
  JSON.stringify(
    {
      buildContext: { isPreview: false },
      ...(cfConfig.accountId ? { accountId: cfConfig.accountId } : {}),
    },
    null,
    2,
  ),
  "utf8",
);

writeFileSync(
  path.join(workerOutDir, "worker.config.json"),
  JSON.stringify(
    {
      ...workerConfigWithoutEntrypoint,
      manifest: {
        type: "complete",
        mainModule,
        modules,
      },
    },
    null,
    2,
  ),
  "utf8",
);

console.log(
  `[build-cf] Built ${Object.keys(modules).length} worker modules (${mainModule}) and static assets into ${path.relative(projectRoot, outputRoot)}`,
);
