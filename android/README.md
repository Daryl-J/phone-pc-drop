# 桌面直传 · Native Android APK (`android/`)

极简、零 Gradle 依赖的 Android 原生外壳（包名 `top.desktopdrop.app`，应用名 `桌面直传`，`minSdk 24` / `targetSdk 34`）。

## 核心能力

- **Warm Editorial Light 首启配置页**：未配置服务器地址时加载暖白内联引导页（`#F9F7F4`），支持输入 `https://...` 域名或直接粘贴 `desktopdrop://pair?server=...&code=...` 链接，也支持随时由 PWA 调用 `window.DesktopDropNative.openServerSetup()` 重新切换服务器。
- **Deep Link 一键扫码配对**：接收 `desktopdrop://pair?server=<https-url>&code=<hex>`，校验 `https://` 后持久化 `server_url` 到 `SharedPreferences`，并直接加载 `${server}/?pair=${code}` 完成 90 秒一次性配对码认领。
- **多选图库 / 视频选择器**：实现 `WebChromeClient.onShowFileChooser`，支持多图原图及 ≤ 250 MB 视频选择。
- **零 OOM 系统分享面板（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）**：
  - 提取 `EXTRA_TEXT` / `EXTRA_SUBJECT` 及 `content://` 媒体 URI（通过 `OpenableColumns` + `AssetFileDescriptor` 获取精确文件名、MIME 与字节数）。
  - 注册一次性随机 `nonce`，在 `WebViewClient.shouldInterceptRequest`（及 `ServiceWorkerClient`）中拦截同源请求 `https://<serverHost>/__android_share/<nonce>/<index>?start=<n>&end=<m>`，通过 `ContentResolver.openInputStream` + 精确 `skip` + `BoundedInputStream` 流式返回切片（不开启本地 HTTP 端口、不将 250 MB 视频读入内存）。
  - 通过 `window.DesktopDropNative` 与 `CustomEvent("desktopdrop:native-share")` 通知 PWA，实现大视频直走分片上传。

## 目录结构

```text
android/
├─ AndroidManifest.xml                  包名、权限与 Intent Filter（MAIN / VIEW desktopdrop://pair / SEND / SEND_MULTIPLE）
├─ build_apk.py                         零 Gradle Python 一键打包脚本（Windows + Linux CI 自适应）
├─ README.md                            本说明文档
├─ .gitignore                           忽略 build/ 与 *.jks
├─ res/
│   ├─ mipmap-*/ic_launcher.png         由 public/icon-512.png 自动生成
│   └─ values/{colors,strings,styles}.xml
├─ src/top/desktopdrop/app/
│   └─ MainActivity.java                WebView 宿主、Deep Link、文件选择器与零 OOM 分享流桥接
└─ tools/
    └─ strip_method_parameters.py       移除 JDK 21 合成 MethodParameters 属性以规避 build-tools 34 d8 NPE
```

## 构建命令

### 本机 Windows 构建

脚本会自动定位 `C:\Users\<user>\smu-android-sdk`（也可通过 `DESKTOP_DROP_ANDROID_SDK` / `ANDROID_HOME` 指定）：

```powershell
python android/build_apk.py
```

- 产物输出至：`android/dist/desktop-drop.apk`
- 本机签名密钥默认使用：`%USERPROFILE%\.gemini\secrets\desktop-drop-android.jks`（缺失时自动生成 RSA 2048 PKCS12 密钥，也可通过环境变量 `DESKTOP_DROP_KEYSTORE` 指定，不会动用任何其他项目密钥或写入仓库目录）。

### GitHub Actions (`ubuntu-latest`) CI 构建

在 `ubuntu-latest` 上脚本会自动读取 `$ANDROID_HOME` / `$ANDROID_SDK_ROOT` 与 `$JAVA_HOME` / `PATH` 中的工具链：

```bash
python3 android/build_apk.py
```

- 若已配置 `DESKTOP_DROP_KEYSTORE`（配合 `DESKTOP_DROP_KEYSTORE_PASS` / `DESKTOP_DROP_KEY_PASS` / `DESKTOP_DROP_KEY_ALIAS`），将使用发布签名密钥；
- 若未配置 `DESKTOP_DROP_KEYSTORE`（如 PR 构建），自动在 `android/build/ci-release.jks` 生成临时签名密钥完成签名与校验（不污染仓库）。

## JS Bridge 接口契约 (`window.DesktopDropNative`)

- `window.DesktopDropNative.consumePendingShareJson(): string | null`
  读取并原子清空待处理的系统分享 JSON：
  ```json
  {
    "title": "...",
    "text": "...",
    "files": [
      { "name": "video.mp4", "type": "video/mp4", "size": 104857600, "url": "/__android_share/<nonce>/0" }
    ]
  }
  ```
- `window.DesktopDropNative.openServerSetup(): void`
  切回原生服务器配置页以更改或重新配对 `https://` 服务器。
- `window.DesktopDropNative.getServerUrl(): string`
  返回当前已保存的 `https://` 服务器 Origin（未配置时返回空字符串）。
- 事件通知：`window` 上会派发 `new CustomEvent("desktopdrop:native-share")`（冷启动加载完成后若有待处理分享，或热启动 `onNewIntent` 收到新分享时）。
