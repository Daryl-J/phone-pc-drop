# phone-pc-drop (桌面直传)

**English** | [简体中文](README.md)

> A self-hosted, warm-editorial **two-way phone ↔ PC drop inbox** (`v1.2.0`) for transferring links (Douyin, WeChat Channels/Articles, Bilibili, Xiaohongshu, Kuaishou), notes, lossless photos, general files, and up to **250 MB** videos between **iPhone / Android** and **Windows** — even when your PC is asleep.
>
> Zero credit card required on Cloudflare (**Workers + D1 + KV**), **90-second one-time QR pairing**, **~50 KB zero-Gradle Android APK** (zero-OOM byte-slice sharing + system `DownloadManager`), **iOS PWA + Apple Shortcuts**, and a **Tauri v2 frameless Windows desktop app** (`127.0.0.1:43821`) with warm-editorial sidebar overview, **`Alt+Shift+D`** global wakeup, drag-and-drop / `Ctrl+V` PC-to-phone sending, local SQLite search, and automatic cloud cleanup.

---

## Key Features

- **Zero-Card Cloudflare Free Stack**: Runs purely on **Cloudflare Workers + D1 + KV** — **no R2 required** (no credit card / PayPal binding). Enforces an **850 MiB** cloud staging guardrail, deletes chunks immediately on desktop ACK, and auto-expires stale items via 72-hour KV TTL.
- **90-Second One-Time QR Pairing**: Click **「手机扫码连接」** on desktop to generate an offline vector SVG QR code backed by a single-use 90-second code in D1. Scan with iPhone/Android camera (or use the dedicated `desktopdrop://pair` deep link for the Android APK) — no manual token copying required.
- **Two-Way Memory-Safe Large Transfers (Phone ↔ PC, up to 250 MB)**:
  - **Phone → PC**: Both the PWA (`file.slice()`) and the native Android APK (`WebViewClient.shouldInterceptRequest` byte-range streaming) upload in **8 MiB sequential chunks** with per-chunk **SHA-256 verification**, retries, and resume.
  - **PC → Phone**: Click **「发给手机」**, drag-and-drop any file onto the desktop window, or press **`Ctrl+V`** to paste screenshots/text directly. Phones receive items in the **「来自电脑」** inbox tab and save media/files via **60-second HMAC-signed streaming URLs** (no iOS Safari memory blow-up; Android APK automatically hands off to system `DownloadManager` into `Download/`).
- **Rich Domestic Short-Video Link Cards (No Video Downloads)**:
  - Automatically cleans share copy and identifies **Douyin, WeChat Channels, WeChat Articles, Bilibili, Xiaohongshu, and Kuaishou**.
  - On Windows, the local enricher fetches titles, authors, and high-res covers directly (bypassing overseas proxies via `--no-proxy-server` / proxy-free HTTP agents) while strictly blocking media stream downloads.
- **Local-First Windows Desktop Viewer**:
  - Lossless videos and original photos land directly in `Desktop\手机直传\{视频, 图片}` (never overwriting existing filenames).
  - Local SQLite (`node:sqlite`) full-text search, `127.0.0.1:43821` RFC 7233 HTTP `Range` streaming player, SSE live updates, one-click image copy, Explorer reveal, and Recycle Bin safe delete.

---

## Comparison

| Dimension | **phone-pc-drop** | WeChat File Transfer | LocalSend | R2 Web File Pools |
| --- | --- | --- | --- | --- |
| **Two-way & offline-capable** | ✅ **Phone ↔ PC two-way**, works across 5G & sleep | ✅ WeChat servers | ❌ Same LAN & online only | ✅ Manual web pool |
| **Lossless photos & ≤ 250 MB video** | ✅ Lossless + 8 MiB chunked SHA-256 | ❌ Heavily compressed | ✅ Lossless | ✅ Storage-dependent |
| **Zero credit card on Cloudflare** | ✅ **D1 + KV free tier** | ✅ N/A | ✅ N/A | ❌ R2 requires card |
| **Short-video link cover cards** | ✅ Cover, author, summary & search | ❌ Raw text clutter | ❌ Files only | ❌ Files only |
| **OS Share Sheet integration** | ✅ iOS Shortcuts + **48 KB Android APK** / WebAPK | ⚠️ Inside WeChat only | ⚠️ Receiver must be open | ❌ Manual web upload |
| **Auto-lands on Desktop** | ✅ Automatic + instant cloud cleanup | ❌ Hidden cache folder | ✅ Local folder | ❌ Manual browser download |

---

## Architecture

```mermaid
flowchart LR
    subgraph Mobile["Mobile Clients (Offline-Capable)"]
        IOS["iPhone\nSafari PWA + Apple Shortcuts"]
        AND["Android\n48 KB Native APK / WebAPK\n(Zero-OOM Byte-Slice Stream)"]
    end

    subgraph CF["Cloudflare Free Relay (Zero Credit Card)"]
        W["Cloudflare Worker\nBearer Auth + 90s Pairing + 850 MiB Guard"]
        D1[("D1 SQLite\nQueue Metadata / Chunk Hashes / Pair Codes")]
        KV[("KV Namespace\n8 MiB Chunks & Covers (Zero KV.list)")]
        W <--> D1
        W <--> KV
    end

    subgraph PC["Windows Local Desktop (127.0.0.1:43821)"]
        SYNC["Sync Engine\nPoll -> SHA-256 Verify -> Atomic Drop -> ACK"]
        ENR["Metadata Enricher\nDirect HTTP + Headless Edge (No Media Stream)"]
        DB[("Local SQLite\nSearch & Metadata Index")]
        FS["Desktop\\手机直传\\\nVideos & Photos"]
        UI["Tauri v2 Native App / Edge App"]
        SYNC --> FS
        SYNC --> DB
        SYNC --> ENR
        ENR --> DB
        UI <--> DB
        UI <--> FS
    end

    IOS -- "<=15 MiB direct / 8 MiB chunks" --> W
    AND -- "desktopdrop://pair + 8 MiB chunks" --> W
    SYNC -- "HTTPS pull + ACK delete KV" --> W
```

---

## Quick Start

### 1. Deploy the Cloudflare Relay (~3 minutes, zero credit card)

Prerequisites: **Node.js 24+** and any domain managed on Cloudflare DNS (free plan).

```bash
# 1. Clone the repository
git clone https://github.com/Daryl-J/phone-pc-drop.git
cd phone-pc-drop

# 2. Install & log in to the official Cloudflare CLI
npm install --global cf
cf auth login

# 3. Run the zero-dependency interactive setup wizard (supports --dry-run)
npm run setup
```

`npm run setup` prompts for your **Cloudflare Account ID**, **custom domain** (e.g. `drop.your-domain.com`), and optional **local proxy**, then automatically:
1. Generates a 32-byte random `DROP_API_TOKEN`;
2. Provisions `desktop-drop-db` (D1) and `desktop-drop-kv` (KV);
3. Writes git-ignored `cloudflare.config.ts`, `.env.local`, and `../.secrets/desktop-drop.env`;
4. Runs D1 migrations (`migrations/0001_init.sql` & `migrations/0002_pairing.sql`);
5. Builds and deploys via `cf deploy --prebuilt --secrets-file ...`.

> For manual setup, see [cloudflare.config.example.ts](cloudflare.config.example.ts) and [.env.example](.env.example).

### 2. Launch the Windows Desktop App

- **Option A (Recommended): Download Installer**
  - Grab `Desktop Drop_*.exe` (NSIS) or `.msi` from [GitHub Releases](https://github.com/Daryl-J/phone-pc-drop/releases). Includes native system tray, auto-start, single-instance guard, and bundled Node runtime — no local environment setup required.
- **Option B: Run from Source (Windows PowerShell)**
  ```powershell
  npm run start:desktop

  # Optional: create Desktop shortcut + silent Startup tray host
  powershell -ExecutionPolicy Bypass -File scripts/install-desktop.ps1
  ```
- Optional local enrichers: install `ffmpeg` (for video first-frame thumbnails & duration) and Python `playwright` (reuses system Microsoft Edge for Douyin/WeChat Channel covers).

### 3. Pair Your Phone via 90s QR Code

1. Open the desktop app and click **「手机扫码连接」** (Pair Phone).
2. **iPhone**: Scan the QR code with iOS Camera → opens Safari and pairs automatically → tap Share → **Add to Home Screen**. See [SHORTCUT_SETUP.md](SHORTCUT_SETUP.md) for the 3-step Apple Shortcut setup.
3. **Android**:
   - **Native APK (Recommended, ~48 KB)**: Download `desktop-drop.apk` from [GitHub Releases](https://github.com/Daryl-J/phone-pc-drop/releases), toggle to **Android APK QR** on desktop, and scan `desktopdrop://pair`. Afterwards, use **Share → 桌面直传** from any Android app to stream links, photos, or ≤ 250 MB videos directly to your PC.
   - **WebAPK (Chrome / Edge)**: Scan the regular QR code and tap **Install App** to register native Web Share Target.

---

## Building `.exe` & `.apk`

### Android APK (Zero-Gradle, ~48 KB)

Requires Python 3, JDK 17/21, and Android SDK (`build-tools` + `android-34` platform jar):

```bash
npm run build:android
# Output: android/dist/desktop-drop.apk
```

See [android/README.md](android/README.md) for SDK and keystore environment variables.

### Windows `.exe` / `.msi` (Tauri v2)

Requires Rust toolchain and `@tauri-apps/cli@2`:

```powershell
New-Item -ItemType Directory -Force -Path "dist-bundle", "dist-bundle/worker" | Out-Null
Copy-Item -Recurse -Force "desktop" "dist-bundle/desktop"
Copy-Item -Force "worker/parser.js" "dist-bundle/worker/parser.js"
Copy-Item -Force "package.json" "dist-bundle/package.json"
Copy-Item -Force (Get-Command node).Source "dist-bundle/node.exe"

npx @tauri-apps/cli@2 build
```

### Automated GitHub Actions Releases

- [.github/workflows/ci.yml](.github/workflows/ci.yml): Runs the full Node 24 test suite, Python `py_compile`, and Tauri config checks on every push/PR to `main`.
- [.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml): Triggered by pushing a `v*` tag (e.g. `git tag v1.0.0 && git push origin v1.0.0`) or manual workflow dispatch; builds Windows `.exe`/`.msi` and Android `desktop-drop.apk` and attaches them to a GitHub Release.

---

## Development & Security

```bash
npm test                     # Run all 62 unit & integration tests (zero npm dependencies)
npm run setup -- --dry-run   # Preview Cloudflare setup commands safely
npm run build:cf             # Build Worker + PWA assets into .cloudflare/output/v0
```

- **No committed secrets**: `cloudflare.config.ts`, `.env.local`, `.secrets/`, `*.jks`, and `*.keystore` are git-ignored by default.
- **Loopback-only desktop server**: Strictly binds `127.0.0.1` with path-traversal whitelisting (`assertPathWithin`) and argument-array subprocess execution.
- **Zero `KV.list()` & 50-subrequest safety**: All queue queries and quota checks use Cloudflare D1; expired chunks rely on KV TTL with batched D1 cleanup.

## License

[MIT License](LICENSE) © 2026 phone-pc-drop Contributors
