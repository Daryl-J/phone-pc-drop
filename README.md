# 手机直传桌面 · phone-pc-drop

**简体中文** | [English](README.en.md)

> **English Summary:** **phone-pc-drop** (`桌面直传`, `v1.3.1`) is a self-hosted, warm-editorial **two-way phone ↔ PC drop inbox** for transferring links (Douyin, WeChat Channels/Articles, Bilibili, Xiaohongshu, Kuaishou), notes, lossless photos, general files, and up to **250 MB** videos between **iPhone / Android** and **Windows** — even when your PC is asleep. Built on **Cloudflare Workers + D1 + KV** (zero credit card required), an interactive **PWA + Apple Shortcuts + ~50 KB zero-Gradle Android APK** (zero-OOM byte-slice sharing + system `DownloadManager`), and a local-first **Windows Desktop Daemon / Tauri v2 frameless native app** (`127.0.0.1:43821`) with sidebar overview dashboard, warm-charcoal dark mode across desktop & mobile, **`Alt+Shift+D`** global wakeup, 90s QR pairing, drag-and-drop / `Ctrl+V` PC-to-phone sending, and headless-Edge link cover cards.

一个暖白极简、本地优先、**无需绑定信用卡**的**手机 ↔ 电脑双向互传**平台：
- **手机 → 电脑**：从 iPhone / Android 随时把**抖音、视频号、B站、小红书、快手、公众号链接**以及**无损原图、≤ 250 MB 大视频**发到 Windows 桌面——电脑关机也能先存云端，开机自动拉取、逐片校验 SHA-256 并无损落盘到 `桌面\手机直传\`，随即自动清理云端释放配额。
- **电脑 → 手机**：在桌面 App 点击 **「发给手机」**、直接把任何文件/视频/PDF/压缩包**拖进窗口**或 **`Ctrl+V` 粘贴截图/文字**，手机端切换到 **「来自电脑」** 收件箱即可流式直链保存（不爆 iOS Safari 内存，Android 自动走系统 `DownloadManager` 落盘到 `Download/` 目录），取走一键清理云端。

---

## 核心特性

- **零绑卡 Cloudflare 免费栈**：纯 Workers + D1 + KV 运行（**不依赖 R2**，无需在 Cloudflare 绑定信用卡），个人 850 MiB 水位护栏 + 拉取后即时清理，轻松循环使用。
- **90 秒一次性扫码配对**：电脑端一键生成 90 秒单次有效二维码（支持网页直扫与 Android 原生 `desktopdrop://pair` 深度链接），手机扫码即自动完成配置，无需手动抄写长 Token。
- **双向流式直传（手机 ↔ 电脑，≤ 250 MB 不爆内存）**：
  - 手机发电脑：PWA 与原生 Android APK 均采用 **8 MiB 顺序切片**（`file.slice()` / `WebViewClient.shouldInterceptRequest` 流式读取）+ 逐片 `SHA-256` 校验 + 断点续传；
  - 电脑发手机：桌面支持弹窗选文件、**全窗拖入文件**、**`Ctrl+V` 粘贴截图/文本**（支持通用文件、PDF、压缩包、图片、视频），手机通过 **60 秒 HMAC 一次性签名流式直链**下载（Worker 逐片拉流输出，iOS 不爆内存，Android 原生 APK 自动接入 `DownloadManager` 写入系统下载目录）。
- **国内平台智能解析与防反爬隔离**：
  - 自动识别 **抖音 / 微信视频号 / 公众号 / B站 / 小红书 / 快手** 并清洗口令文案；
  - 电脑端使用无痕后台 Edge（`--no-proxy-server`）**直连国内站点提取标题、作者与高清封面**，不下载平台视频流、不干扰海外代理，同时完整保留原始链接，失败不报错、卡片可正常打开。
- **本地优先 Windows 桌面端**：SQLite 本地索引 + `127.0.0.1:43821` 本地 HTTP Range 播放 & SSE 实时推送；原图/视频实体文件直接落盘至 `桌面\手机直传\{视频, 图片}`，支持一键在资源管理器定位、图片一键复制剪贴板、系统默认播放器打开与右键彻底删除。

---

## 横向对比：为什么做 phone-pc-drop？

| 对比维度 | **phone-pc-drop（桌面直传）** | 微信文件传输助手 | LocalSend | R2 / 网盘网页中转 |
| --- | --- | --- | --- | --- |
| **双向互传与离线收发** | ✅ **手机 ↔ 电脑双向**，关机/异地都能存云端 | ✅ 依赖微信服务器 | ❌ 必须同局域网双端同时在线 | ✅ 需手动上传下载 |
| **媒体画质与体积上限** | ✅ **原图无损 / ≤ 250 MB 视频** | ❌ 图片视频常被二次压缩 | ✅ 原图原视频无损 | ✅ 取决于对象存储 |
| **需要绑定信用卡吗** | ✅ **零绑卡**（D1 + KV 免费层） | ✅ 无需 | ✅ 无需 | ❌ R2 需先绑定支付方式 |
| **国内平台链接整理** | ✅ 自动清洗口令 + 封面 + 分类检索 | ❌ 纯聊天流水账，过期失效 | ❌ 无链接解析与归档 | ❌ 仅能传文件 |
| **手机系统分享菜单一键发送** | ✅ iOS 快捷指令 + **48 KB 原生 APK** | ⚠️ 需切进微信选联系人 | ⚠️ 需等接收端在线 | ❌ 通常需打开网页上传 |
| **数据与文件归属** | ✅ 私人 Cloudflare + 本机桌面文件夹 | ❌ 私有封闭缓存目录 | ✅ 本机目录 | ⚠️ 需手动下载整理 |

---

## 系统架构流程图

```mermaid
flowchart LR
    subgraph Mobile["手机端（离线可用）"]
        IOS["iPhone\nSafari PWA + 快捷指令"]
        AND["Android\n48 KB 原生 APK / WebAPK\n(零 OOM 字节切片流)"]
    end

    subgraph CF["Cloudflare 免费云端中转（零绑卡）"]
        W["Cloudflare Worker\nBearer 鉴权 + 90s 配对 + 850 MiB 配额护栏"]
        D1[("D1 SQLite\n条目元数据 / 分片校验 / 配对码")]
        KV[("KV Namespace\n8 MiB 分片 & 封面暂存")]
        W <--> D1
        W <--> KV
    end

    subgraph PC["Windows 本地桌面端 (127.0.0.1:43821)"]
        SYNC["Sync Engine\n轮询拉取 → SHA-256 校验 → ACK 清云端"]
        ENR["Metadata Enricher\n无代理直连 B站/公众号 + 无痕 Edge"]
        DB[("本地 SQLite\n全文检索 / 状态索引")]
        FS["桌面\\手机直传\\\n视频\\ & 图片\\ 无损落盘"]
        UI["Tauri v2 托盘桌面壳 / Edge App"]
        SYNC --> FS
        SYNC --> DB
        SYNC --> ENR
        ENR --> DB
        UI <--> DB
        UI <--> FS
    end

    IOS -- "≤15 MiB 直传 / 8 MiB 分片" --> W
    AND -- "desktopdrop://pair + 8 MiB 分片" --> W
    SYNC -- "HTTPS 拉取 + ACK 删除 KV" --> W
```

---

## 三端快速上手

### 第 1 步：一键部署 Cloudflare 云端（约 3 分钟，零绑卡）

前置要求：**Node.js 24+**、一个托管在 Cloudflare 的自定义域名（DNS 免费版即可）。

```bash
# 1. 克隆仓库
git clone https://github.com/Daryl-J/phone-pc-drop.git
cd phone-pc-drop

# 2. 安装并登录 Cloudflare 官方 CLI（若未安装）
npm install --global cf
cf auth login

# 3. 运行零依赖交互式向导（支持先用 --dry-run 预览）
npm run setup
```

`npm run setup` 会引导你输入 **Cloudflare Account ID**、**自定义域名**（如 `drop.your-domain.com`）和可选的**本地代理地址**，随后自动完成：
1. 生成 32 字节高强度随机 `DROP_API_TOKEN`；
2. 通过 `cf` 自动创建 `desktop-drop-db`（D1）与 `desktop-drop-kv`（KV）；
3. 写入本地被 `.gitignore` 忽略的 `cloudflare.config.ts`、`.env.local` 以及外部密钥文件 `../.secrets/desktop-drop.env`；
4. 执行数据库迁移 `migrations/0001_init.sql` 与 `migrations/0002_pairing.sql`；
5. 打包并执行 `cf deploy --prebuilt --secrets-file ...` 将 PWA 与 API 部署至你的域名。

> 如需手动配置，可参考模板 [cloudflare.config.example.ts](cloudflare.config.example.ts) 与 [.env.example](.env.example)。

---

### 第 2 步：启动 Windows 桌面端

你可以选择以下任一方式运行电脑端：

- **方式 A（推荐）：直接下载桌面端安装包**
  - 前往 [GitHub Releases](https://github.com/Daryl-J/phone-pc-drop/releases) 下载 `Desktop Drop_*.exe`（NSIS 安装包）或 `.msi`，安装后即带系统托盘、开机自启与内嵌运行时，无需配置环境。
- **方式 B：本机源码直启 & 安装桌面快捷方式（PowerShell）**
  ```powershell
  # 启动本地守护进程与桌面界面（http://127.0.0.1:43821）
  npm run start:desktop

  # 可选：生成桌面「桌面直传」快捷方式 + 开机托盘自启（隐藏黑框 + 自动继承 Windows 系统代理）
  powershell -ExecutionPolicy Bypass -File scripts/install-desktop.ps1
  ```
- 若希望桌面端直接渲染本地视频首帧海报并后台无痕抓抖音/视频号封面：
  - 安装 `ffmpeg` 并确保其在 `PATH` 或 `%USERPROFILE%\bin` 下可用；
  - 安装 Python `playwright`（`pip install playwright`，无需额外下载浏览器内核，直接复用系统 Microsoft Edge）。

---

### 第 3 步：手机端 90 秒扫码配对与系统分享

1. 在电脑端点击顶栏 **「手机扫码连接」**，生成 90 秒一次性二维码。
2. **iPhone**：用相机扫码在 Safari 打开并自动配对 → 点「添加到主屏幕」→ 按 [SHORTCUT_SETUP.md](SHORTCUT_SETUP.md) 3 步配置 Apple 快捷指令。
3. **Android**：安装 GitHub Releases 中的 `desktop-drop.apk`（仅 ~48 KB）→ 在电脑端切到「Android App 扫码」扫码即完成配对；之后在抖音、相册、微信等任意 App 点 **「分享」→「桌面直传」**，即可直接将链接、多图或 ≤ 250 MB 大视频发往电脑。

完整图文步骤与故障排查见 👉 **[手机端接入与系统分享配置指南（SHORTCUT_SETUP.md）](SHORTCUT_SETUP.md)**。

---

## 本地构建 `.exe` 与 `.apk`（含 GitHub Releases 自动发布）

### 1. 本地构建 Android APK（零 Gradle，~48 KB）

只需任意 Android SDK（`build-tools` + `android.jar`）与 JDK 17/21 + Python 3：

```bash
npm run build:android
# 或
python android/build_apk.py
```

输出文件：`android/dist/desktop-drop.apk`（支持 `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `DESKTOP_DROP_ANDROID_SDK` 自动探测；详见 [android/README.md](android/README.md)）。

### 2. 本地构建 Windows `.exe` / `.msi`（Tauri v2）

需安装 Rust 工具链与 `@tauri-apps/cli@2`：

```powershell
# 1. 组装自包含运行时目录 dist-bundle/
New-Item -ItemType Directory -Force -Path "dist-bundle", "dist-bundle/worker" | Out-Null
Copy-Item -Recurse -Force "desktop" "dist-bundle/desktop"
Copy-Item -Force "worker/parser.js" "dist-bundle/worker/parser.js"
Copy-Item -Force "package.json" "dist-bundle/package.json"
Copy-Item -Force (Get-Command node).Source "dist-bundle/node.exe"

# 2. 打包 NSIS (.exe) 与 MSI 安装包
npx @tauri-apps/cli@2 build
```

### 3. GitHub Actions 自动构建与发布

仓库内置两条工作流：
- [.github/workflows/ci.yml](.github/workflows/ci.yml)：每次 push / PR 到 `main` 自动执行 `node --test tests/*.test.mjs`、`py_compile` 与 Tauri JSON 校验；
- [.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)：推送 `v*` 标签（如 `git tag v1.0.0 && git push origin v1.0.0`）或在 Actions 手动触发后，自动在云端同时编译 Windows `.exe` / `.msi` 与 Android `desktop-drop.apk` 并上传至 GitHub Releases。

---

## 测试与目录结构

```bash
npm test                     # 运行全部单元与集成测试（node --test tests/*.test.mjs）
npm run setup -- --dry-run   # 预览 Cloudflare 一键部署向导
npm run build:cf             # 预构建 Worker 与 PWA 资源至 .cloudflare/output/v0
```

```text
phone-pc-drop/
├── worker/            # Cloudflare Worker API、D1/KV 存储、Bearer 鉴权、国内链接解析
├── migrations/        # D1 数据库表结构与 90s 扫码配对表迁移脚本
├── public/            # 暖白极简 PWA 发件台（8 MiB 分片器、SW 离线壳、Web/Native Share 桥接）
├── desktop/           # Windows 本地守护进程、SQLite 索引、HTTP Range/SSE、无痕 Edge 富化、桌面 UI
├── src-tauri/         # Tauri v2 Windows 原生桌面壳（系统托盘、开机自启、单实例）
├── android/           # 零 Gradle ~48 KB 原生 Android WebView 壳与一键打包脚本
├── scripts/           # Cloudflare Setup 向导、预构建脚本、Windows 托盘/快捷方式安装脚本
└── tests/             # 全栈 Node test runner 测试套件
```

---

## 安全与开源隐私说明

- **严禁提交个人凭证**：`cloudflare.config.ts`、`.env.local`、`.secrets/`、`*.jks`、`*.keystore` 均已在 `.gitignore` 中默认忽略。
- **本地服务回环隔离**：桌面守护进程严格绑定 `127.0.0.1`，所有文件读取、回收站删除与系统打开操作均经过路径白名单校验，防止路径穿越与命令注入。
- **匿名防风控抓取**：桌面端元信息富化器在独立无痕 Edge 会话中运行，不注入个人登录态 Cookie，且严格只提取图文元信息与封面。

## License

[MIT License](LICENSE) © 2026 Desktop Drop Contributors
