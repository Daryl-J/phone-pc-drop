package top.desktopdrop.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.MimeTypeMap;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Native Android WebView shell for Desktop Drop (桌面直传).
 *
 * <p>Provides:
 * <ul>
 *   <li>First-run warm-white server configuration screen (supports HTTPS URL or desktopdrop://pair)</li>
 *   <li>Deep-link auto-pairing via {@code desktopdrop://pair?server=...&code=...}</li>
 *   <li>Multi-file gallery/video picker ({@code onShowFileChooser})</li>
 *   <li>Zero-OOM system share sheet streaming ({@code ACTION_SEND} / {@code ACTION_SEND_MULTIPLE})
 *       over {@code https://<serverHost>/__android_share/<nonce>/<index>?start=<n>&end=<m>}</li>
 * </ul>
 */
public class MainActivity extends Activity {

    private static final String TAG = "DesktopDrop";

    private static final String PREFS_NAME = "desktop_drop_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_SKIPPED_UPDATE_CODE = "skipped_update_code";

    private static final String BRIDGE_NAME = "DesktopDropNative";
    private static final String SHARE_PATH_PREFIX = "/__android_share/";

    private static final String SETUP_BASE_URL = "https://setup.desktopdrop.local/";
    private static final String SETUP_SCHEME = "desktopdrop-setup";

    private static final String PAIR_SCHEME = "desktopdrop";
    private static final String PAIR_HOST = "pair";

    private static final String UPDATE_MANIFEST_PATH = "/app-update.json";
    private static final String UPDATE_APK_FILENAME = "desktop-drop-update.apk";
    private static final long MAX_UPDATE_APK_BYTES = 20L * 1024L * 1024L;

    private static final int BG_WARM_WHITE = 0xFFF9F7F4;
    private static final int BG_WARM_CHARCOAL = 0xFF161513;
    private static final int REQ_FILE_CHOOSER = 0x1001;
    private static final int REQ_UNKNOWN_SOURCES = 0x1002;
    private static final int MAX_SHARE_SESSIONS = 8;
    private static final long MAX_UNKNOWN_SIZE_PROBE_BYTES = 262144000L + 1048576L;

    private WebView webView;
    private ValueCallback<Uri[]> fileChooserCallback;

    private volatile String currentServerUrl;
    private volatile String activeTargetUrl;
    private volatile boolean showingSetupPage;
    private volatile boolean showingErrorPage;
    private volatile boolean serverPageLoaded;
    private volatile boolean autoUpdateCheckedThisLaunch;
    private volatile File pendingInstallApk;

    private final AtomicBoolean updateCheckRunning = new AtomicBoolean(false);
    private final Object shareLock = new Object();
    private String pendingShareJson;

    private final Map<String, ShareSession> activeShareSessions =
            Collections.synchronizedMap(new LinkedHashMap<String, ShareSession>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, ShareSession> eldest) {
                    return size() > MAX_SHARE_SESSIONS;
                }
            });

    private final SecureRandom secureRandom = new SecureRandom();

    // ---------------------------------------------------------------- lifecycle

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        boolean initialDark = isSystemDarkMode();
        int initialBg = initialDark ? BG_WARM_CHARCOAL : BG_WARM_WHITE;
        applyWindowChrome(initialBg, !initialDark);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(initialBg);
        root.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        webView = new WebView(this);
        webView.setBackgroundColor(initialBg);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        root.addView(webView);
        setContentView(root);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            // Keep WebView remote inspection available over USB for troubleshooting.
            WebView.setWebContentsDebuggingEnabled(true);
        }

        currentServerUrl = readSavedServerUrl();
        configureWebView(webView);
        configureServiceWorkerInterception();

        handleIncomingIntent(getIntent(), true);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent, false);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
            webView.pauseTimers();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (fileChooserCallback != null) {
            fileChooserCallback.onReceiveValue(null);
            fileChooserCallback = null;
        }
        if (webView != null) {
            webView.removeJavascriptInterface(BRIDGE_NAME);
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        activeShareSessions.clear();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && !showingSetupPage && !showingErrorPage && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        if (showingSetupPage && hasSavedServerUrl()) {
            loadServerHome();
            return;
        }
        super.onBackPressed();
    }

    // ---------------------------------------------------------------- intents & deep links

    private void handleIncomingIntent(Intent intent, boolean isInitialLaunch) {
        String action = intent == null ? null : intent.getAction();

        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            Uri data = intent.getData();
            if (isPairDeepLink(data)) {
                handlePairDeepLink(data, null);
                return;
            }
        }

        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            boolean queued = enqueueIncomingShare(intent);
            if (hasSavedServerUrl()) {
                if (!showingSetupPage && !showingErrorPage && serverPageLoaded && !isInitialLaunch) {
                    if (queued) {
                        dispatchNativeShareEvent();
                    }
                } else {
                    loadServerHome();
                }
            } else {
                String info = queued
                        ? "已接收系统分享内容，配置服务器地址后将自动填入发件台"
                        : null;
                showSetupScreen(null, null, info);
            }
            return;
        }

        if (isInitialLaunch) {
            if (hasSavedServerUrl()) {
                loadServerHome();
            } else {
                showSetupScreen(null, null, null);
            }
        }
    }

    private boolean isPairDeepLink(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        return PAIR_SCHEME.equalsIgnoreCase(scheme) && PAIR_HOST.equalsIgnoreCase(host);
    }

    private void handlePairDeepLink(Uri pairUri, String rawForErrorUi) {
        String rawServer = pairUri.getQueryParameter("server");
        String normalizedServer = normalizeHttpsServerUrl(rawServer);
        if (normalizedServer == null) {
            String errMsg = "配对链接中的服务器地址无效，必须为 https:// 开头";
            toast(errMsg);
            if (showingSetupPage) {
                showSetupValidationError(errMsg);
            } else if (hasSavedServerUrl() && rawForErrorUi == null) {
                loadServerHome();
            } else {
                showSetupScreen(rawForErrorUi != null ? rawForErrorUi : currentServerUrl, errMsg, null);
            }
            return;
        }

        String rawCode = pairUri.getQueryParameter("code");
        String code = rawCode == null ? "" : rawCode.trim();
        saveServerUrl(normalizedServer);

        String targetUrl = code.isEmpty()
                ? normalizedServer + "/"
                : normalizedServer + "/?pair=" + Uri.encode(code);
        loadServerUrl(targetUrl);
    }

    // ---------------------------------------------------------------- server prefs & navigation

    private String readSavedServerUrl() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String raw = prefs.getString(KEY_SERVER_URL, null);
            return normalizeHttpsServerUrl(raw);
        } catch (Exception e) {
            Log.w(TAG, "readSavedServerUrl failed", e);
            return null;
        }
    }

    private void saveServerUrl(String normalizedUrl) {
        currentServerUrl = normalizedUrl;
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putString(KEY_SERVER_URL, normalizedUrl).apply();
    }

    private boolean hasSavedServerUrl() {
        return currentServerUrl != null && !currentServerUrl.isEmpty();
    }

    /**
     * Validates and normalizes an HTTPS origin string (e.g. {@code https://drop.example.com}).
     * Rejects cleartext HTTP, embedded credentials, whitespace, and empty hosts.
     */
    private static String normalizeHttpsServerUrl(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        try {
            URI parsed = new URI(trimmed);
            String scheme = parsed.getScheme();
            if (scheme == null || !"https".equalsIgnoreCase(scheme)) {
                return null;
            }
            if (parsed.getUserInfo() != null && !parsed.getUserInfo().isEmpty()) {
                return null;
            }
            String host = parsed.getHost();
            if (host == null || host.trim().isEmpty()) {
                return null;
            }
            String path = parsed.getPath();
            if (path != null && !path.isEmpty() && !"/".equals(path)) {
                return null;
            }
            int port = parsed.getPort();
            String lowerHost = host.toLowerCase(Locale.US);
            if (port > 0 && port != 443) {
                return "https://" + lowerHost + ":" + port;
            }
            return "https://" + lowerHost;
        } catch (Exception e) {
            return null;
        }
    }

    private void loadServerHome() {
        if (!hasSavedServerUrl()) {
            showSetupScreen(null, null, null);
            return;
        }
        loadServerUrl(currentServerUrl + "/");
    }

    private void loadServerUrl(String url) {
        if (webView == null) {
            return;
        }
        showingSetupPage = false;
        showingErrorPage = false;
        serverPageLoaded = false;
        activeTargetUrl = url;
        webView.loadUrl(url);
    }

    private boolean isSameServerOrigin(Uri uri, String serverUrl) {
        if (uri == null || serverUrl == null || serverUrl.isEmpty()) {
            return false;
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())) {
            return false;
        }
        Uri server = Uri.parse(serverUrl);
        String sHost = server.getHost();
        String uHost = uri.getHost();
        if (sHost == null || uHost == null || !sHost.equalsIgnoreCase(uHost)) {
            return false;
        }
        return effectiveHttpsPort(server) == effectiveHttpsPort(uri);
    }

    private static int effectiveHttpsPort(Uri uri) {
        int p = uri.getPort();
        return p > 0 ? p : 443;
    }

    // ---------------------------------------------------------------- setup & error screens

    private void showSetupScreen(String prefillValue, String errorMsg, String infoMsg) {
        if (webView == null) {
            return;
        }
        showingSetupPage = true;
        showingErrorPage = false;
        serverPageLoaded = false;

        String initialInput = prefillValue != null
                ? prefillValue
                : (currentServerUrl != null ? currentServerUrl : "");
        boolean canCancel = hasSavedServerUrl();

        String noticeHtml = "";
        if (errorMsg != null && !errorMsg.isEmpty()) {
            noticeHtml = "<div id='setupAlert' class='alert alert--danger'>"
                    + escapeHtml(errorMsg) + "</div>";
        } else if (infoMsg != null && !infoMsg.isEmpty()) {
            noticeHtml = "<div id='setupAlert' class='alert alert--info'>"
                    + escapeHtml(infoMsg) + "</div>";
        } else {
            noticeHtml = "<div id='setupAlert' class='alert' hidden></div>";
        }

        String cancelBtnHtml = canCancel
                ? "<button id='cancelBtn' type='button' class='btn btn--secondary'>返回当前发件台</button>"
                : "";

        String html = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover'>"
                + "<title>桌面直传 · 连接服务</title>"
                + "<style>"
                + ":root{color-scheme:light dark;}"
                + "*{box-sizing:border-box;}"
                + "html,body{margin:0;min-height:100%;background:#F9F7F4;color:#1C1B18;"
                + "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;"
                + "-webkit-tap-highlight-color:transparent;}"
                + "body{padding:max(20px,env(safe-area-inset-top)) 16px max(24px,env(safe-area-inset-bottom));"
                + "display:flex;align-items:flex-start;justify-content:center;}"
                + ".wrap{width:100%;max-width:460px;margin-top:20px;}"
                + ".brand{display:flex;align-items:center;gap:10px;margin-bottom:18px;}"
                + ".mark{width:34px;height:34px;border-radius:10px;background:#FFFFFF;border:1px solid #E6E1D8;"
                + "display:flex;align-items:center;justify-content:center;box-shadow:0 1px 2px rgba(28,27,24,.04);}"
                + "h1{margin:0;font-size:20px;font-weight:700;letter-spacing:-0.01em;}"
                + ".card{background:#FFFFFF;border:1px solid #E6E1D8;border-radius:18px;padding:20px;"
                + "box-shadow:0 2px 10px rgba(28,27,24,.04),0 1px 2px rgba(28,27,24,.03);}"
                + ".title{margin:0 0 6px;font-size:17px;font-weight:600;}"
                + ".sub{margin:0 0 16px;font-size:14px;line-height:1.55;color:#5E5A52;}"
                + "label{display:block;font-size:13px;font-weight:600;color:#5E5A52;margin-bottom:8px;}"
                + "input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid #D5CEC2;"
                + "background:#F9F7F4;color:#1C1B18;font-size:15px;outline:none;font-family:inherit;}"
                + "input:focus{border-color:#2563EB;background:#FFFFFF;box-shadow:0 0 0 3px rgba(37,99,235,.12);}"
                + ".actions{display:flex;flex-direction:column;gap:10px;margin-top:14px;}"
                + ".btn{width:100%;padding:13px 16px;border-radius:12px;border:none;font-size:15px;"
                + "font-weight:600;cursor:pointer;font-family:inherit;}"
                + ".btn--primary{background:#2563EB;color:#FFFFFF;}"
                + ".btn--primary:active{background:#1D4ED8;}"
                + ".btn--secondary{background:#F2EFEA;color:#1C1B18;border:1px solid #E6E1D8;}"
                + ".alert{margin-top:12px;padding:10px 12px;border-radius:10px;font-size:13px;line-height:1.45;}"
                + ".alert--danger{background:#FEF2F2;color:#B91C1C;border:1px solid #FECACA;}"
                + ".alert--info{background:#EFF6FF;color:#1D4ED8;border:1px solid #BFDBFE;}"
                + ".hint{margin-top:16px;padding-top:14px;border-top:1px solid #E6E1D8;"
                + "font-size:13px;line-height:1.6;color:#8C877D;}"
                + "code{font-family:ui-monospace,Consolas,monospace;background:#F2EFEA;color:#1C1B18;"
                + "padding:1px 5px;border-radius:5px;font-size:12px;}"
                + "@media(prefers-color-scheme:dark){"
                + "html,body{background:#161513;color:#F3EFE8;}"
                + ".mark,.card{background:#23201C;border-color:#332F29;box-shadow:0 2px 12px rgba(0,0,0,.28);}"
                + ".sub,label{color:#B8B1A5;}"
                + "input{background:#161513;border-color:#4A443B;color:#F3EFE8;}"
                + "input:focus{border-color:#60A5FA;background:#23201C;box-shadow:0 0 0 3px rgba(96,165,250,.22);}"
                + ".btn--primary{background:#60A5FA;color:#161513;}"
                + ".btn--secondary{background:#2D2924;color:#F3EFE8;border-color:#332F29;}"
                + ".alert--danger{background:rgba(248,113,113,.15);color:#F87171;border-color:rgba(248,113,113,.35);}"
                + ".alert--info{background:rgba(96,165,250,.16);color:#60A5FA;border-color:rgba(96,165,250,.36);}"
                + ".hint{border-color:#332F29;color:#8F887C;}"
                + "code{background:#2D2924;color:#F3EFE8;}"
                + "}"
                + "</style></head><body>"
                + "<div class='wrap'>"
                + "<div class='brand'>"
                + "<span class='mark'><svg width='20' height='20' viewBox='0 0 24 24' fill='none'>"
                + "<path d='M5 15V17C5 18.657 6.343 20 8 20H16C17.657 20 19 18.657 19 17V15' stroke='#1C1B18' stroke-width='2' stroke-linecap='round'/>"
                + "<path d='M12 15V4M12 4L7.5 8.5M12 4L16.5 8.5' stroke='#2563EB' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/>"
                + "</svg></span>"
                + "<h1>桌面直传</h1></div>"
                + "<div class='card'>"
                + "<h2 class='title'>连接你的云端服务器</h2>"
                + "<p class='sub'>输入部署好的 HTTPS 域名，或粘贴电脑端「手机扫码连接」的配对链接。</p>"
                + "<form id='setupForm' novalidate>"
                + "<label for='serverInput'>服务器地址或配对链接</label>"
                + "<input id='serverInput' type='text' inputmode='url' autocomplete='off' "
                + "autocapitalize='none' autocorrect='off' spellcheck='false' "
                + "placeholder='https://drop.example.com 或 desktopdrop://pair?...' "
                + "value='" + escapeHtmlAttr(initialInput) + "' />"
                + noticeHtml
                + "<div class='actions'>"
                + "<button type='submit' class='btn btn--primary'>保存并连接</button>"
                + cancelBtnHtml
                + "</div></form>"
                + "<div class='hint'>"
                + "提示：也可在电脑端打开桌面直传点击「手机扫码连接」，使用系统相机或浏览器扫码直接唤起本应用并完成自动配对。"
                + "<br>仅支持 <code>https://</code> 或 <code>desktopdrop://pair?...</code>。"
                + "</div></div></div>"
                + "<script>"
                + "(function(){"
                + "var form=document.getElementById('setupForm');"
                + "var input=document.getElementById('serverInput');"
                + "var alertEl=document.getElementById('setupAlert');"
                + "var cancelBtn=document.getElementById('cancelBtn');"
                + "window.__setupShowError=function(msg){"
                + "alertEl.className='alert alert--danger';"
                + "alertEl.textContent=msg;"
                + "alertEl.hidden=false;"
                + "};"
                + "form.addEventListener('submit',function(e){"
                + "e.preventDefault();"
                + "var v=(input.value||'').trim();"
                + "if(!v){window.__setupShowError('请输入 https:// 开头的服务器地址或配对链接');input.focus();return;}"
                + "window.location.href='" + SETUP_SCHEME + "://submit?input='+encodeURIComponent(v);"
                + "});"
                + "if(cancelBtn){cancelBtn.addEventListener('click',function(){"
                + "window.location.href='" + SETUP_SCHEME + "://cancel';"
                + "});}"
                + "})();"
                + "</script></body></html>";

        webView.loadDataWithBaseURL(SETUP_BASE_URL, html, "text/html", "utf-8", null);
    }

    private void showSetupValidationError(String message) {
        if (webView == null) {
            return;
        }
        webView.evaluateJavascript(
                "if(window.__setupShowError){window.__setupShowError("
                        + JSONObject.quote(message) + ");}",
                null);
    }

    private void handleSetupCommandUri(Uri uri) {
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.US);
        if ("submit".equals(host) && showingSetupPage) {
            String raw = uri.getQueryParameter("input");
            String trimmed = raw == null ? "" : raw.trim();
            if (trimmed.isEmpty()) {
                showSetupValidationError("请输入服务器地址或配对链接");
                return;
            }
            Uri maybePair = Uri.parse(trimmed);
            if (isPairDeepLink(maybePair)) {
                handlePairDeepLink(maybePair, trimmed);
                return;
            }
            String normalized = normalizeHttpsServerUrl(trimmed);
            if (normalized == null) {
                showSetupValidationError("服务器地址无效：请填写完整的 https:// 域名（不支持 http:// 或带路径链接）");
                return;
            }
            saveServerUrl(normalized);
            String inlinePair = maybePair.getQueryParameter("pair");
            if (inlinePair != null && !inlinePair.trim().isEmpty()) {
                loadServerUrl(normalized + "/?pair=" + Uri.encode(inlinePair.trim()));
            } else {
                loadServerHome();
            }
            return;
        }
        if ("cancel".equals(host) && showingSetupPage) {
            loadServerHome();
            return;
        }
        if ("retry".equals(host) && showingErrorPage) {
            if (activeTargetUrl != null && !activeTargetUrl.isEmpty()) {
                loadServerUrl(activeTargetUrl);
            } else {
                loadServerHome();
            }
            return;
        }
        if ("open-setup".equals(host) && showingErrorPage) {
            showSetupScreen(currentServerUrl, null, null);
        }
    }

    private void showConnectionErrorScreen(String description, String failingUrl) {
        if (webView == null) {
            return;
        }
        showingSetupPage = false;
        showingErrorPage = true;
        serverPageLoaded = false;

        String html = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover'>"
                + "<title>连接失败</title>"
                + "<style>"
                + "*{box-sizing:border-box;}"
                + "body{margin:0;padding:24px 16px;background:#F9F7F4;color:#1C1B18;"
                + "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;}"
                + ".card{max-width:460px;margin:28px auto 0;background:#FFFFFF;border:1px solid #E6E1D8;"
                + "border-radius:18px;padding:20px;box-shadow:0 2px 10px rgba(28,27,24,.04);}"
                + "h2{margin:0 0 8px;font-size:18px;}"
                + "p{margin:0 0 14px;font-size:14px;line-height:1.55;color:#5E5A52;}"
                + ".meta{background:#F2EFEA;border-radius:10px;padding:10px 12px;font-size:12px;"
                + "color:#5E5A52;word-break:break-all;margin-bottom:16px;}"
                + ".btn{width:100%;padding:12px 16px;border-radius:12px;border:none;font-size:15px;"
                + "font-weight:600;cursor:pointer;margin-top:8px;}"
                + ".btn--primary{background:#2563EB;color:#FFFFFF;}"
                + ".btn--secondary{background:#F2EFEA;color:#1C1B18;border:1px solid #E6E1D8;}"
                + "</style></head><body>"
                + "<div class='card'>"
                + "<h2>无法连接到桌面直传服务器</h2>"
                + "<p>请检查手机网络是否可用，或确认服务器域名填写正确。</p>"
                + "<div class='meta'>地址：" + escapeHtml(failingUrl == null ? "" : failingUrl)
                + "<br>详情：" + escapeHtml(description == null ? "网络错误" : description) + "</div>"
                + "<button class='btn btn--primary' onclick=\"location.href='" + SETUP_SCHEME + "://retry'\">重试连接</button>"
                + "<button class='btn btn--secondary' onclick=\"location.href='" + SETUP_SCHEME + "://open-setup'\">更换服务器地址</button>"
                + "</div></body></html>";

        webView.loadDataWithBaseURL(SETUP_BASE_URL, html, "text/html", "utf-8", null);
    }

    // ---------------------------------------------------------------- WebView setup

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView(WebView view) {
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        String defaultUa = s.getUserAgentString();
        if (defaultUa != null && !defaultUa.contains("DesktopDropAndroid")) {
            s.setUserAgentString(defaultUa + " DesktopDropAndroid/" + getLocalVersionName());
        }

        view.addJavascriptInterface(new DesktopDropNativeBridge(), BRIDGE_NAME);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                WebResourceResponse shareResponse = interceptShareRequest(request);
                if (shareResponse != null) {
                    return shareResponse;
                }
                return super.shouldInterceptRequest(v, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                return handleNavigationUri(request == null ? null : request.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                return handleNavigationUri(url == null ? null : Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView v, String url, Bitmap favicon) {
                super.onPageStarted(v, url, favicon);
                if (url != null && !url.startsWith(SETUP_BASE_URL)) {
                    serverPageLoaded = false;
                }
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                super.onPageFinished(v, url);
                if (showingSetupPage || showingErrorPage || url == null) {
                    return;
                }
                if (isSameServerOrigin(Uri.parse(url), currentServerUrl)) {
                    serverPageLoaded = true;
                    if (hasPendingShare()) {
                        dispatchNativeShareEvent();
                    }
                    if (!autoUpdateCheckedThisLaunch) {
                        autoUpdateCheckedThisLaunch = true;
                        checkForAppUpdate(false);
                    }
                }
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request == null || !request.isForMainFrame()) {
                    return;
                }
                if (showingSetupPage) {
                    return;
                }
                Uri failedUri = request.getUrl();
                String failedUrl = failedUri == null ? "" : failedUri.toString();
                if (failedUrl.startsWith(SETUP_BASE_URL)) {
                    return;
                }
                String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString()
                        : "连接失败";
                Log.e(TAG, "onReceivedError url=" + failedUrl + " desc=" + desc);
                showConnectionErrorScreen(desc, failedUrl);
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView v, int errorCode, String description, String failingUrl) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    return;
                }
                if (showingSetupPage || (failingUrl != null && failingUrl.startsWith(SETUP_BASE_URL))) {
                    return;
                }
                showConnectionErrorScreen(description, failingUrl);
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooserCallback != null) {
                    fileChooserCallback.onReceiveValue(null);
                    fileChooserCallback = null;
                }
                fileChooserCallback = callback;
                Intent chooser = buildFileChooserIntent(params);
                try {
                    startActivityForResult(chooser, REQ_FILE_CHOOSER);
                    return true;
                } catch (ActivityNotFoundException e) {
                    Log.e(TAG, "No file chooser available", e);
                    fileChooserCallback = null;
                    toast("当前设备没有可用的文件选择器");
                    callback.onReceiveValue(null);
                    return false;
                }
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                if (cm != null) {
                    Log.i(TAG + "/console", cm.message() + " @" + cm.sourceId() + ":" + cm.lineNumber());
                }
                return true;
            }

            @Override
            public boolean onJsAlert(WebView v, String url, String message, final JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("提示")
                        .setMessage(message)
                        .setPositiveButton("好", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.confirm();
                            }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override
                            public void onCancel(DialogInterface dialog) {
                                result.cancel();
                            }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView v, String url, String message, final JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("确认")
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.confirm();
                            }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.cancel();
                            }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override
                            public void onCancel(DialogInterface dialog) {
                                result.cancel();
                            }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView v, String url, String message, String defaultValue,
                                      final JsPromptResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                final EditText input = new EditText(MainActivity.this);
                input.setText(defaultValue == null ? "" : defaultValue);
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle(message == null ? "输入" : message)
                        .setView(input)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.confirm(input.getText().toString());
                            }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                result.cancel();
                            }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override
                            public void onCancel(DialogInterface dialog) {
                                result.cancel();
                            }
                        })
                        .show();
                return true;
            }
        });

        view.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                handleWebViewDownload(url, userAgent, contentDisposition, mimeType);
            }
        });
    }

    private void handleWebViewDownload(String url, String userAgent,
                                       String contentDisposition, String mimeType) {
        if (url == null || url.trim().isEmpty()) {
            return;
        }
        Uri uri = Uri.parse(url.trim());
        if (!isSameServerOrigin(uri, currentServerUrl)) {
            openExternalDownloadIfSafe(uri);
            return;
        }

        String guessedName = URLUtil.guessFileName(url, contentDisposition, mimeType);
        String rfc5987Name = extractRfc5987FileName(contentDisposition);
        String safeFilename = sanitizeFileName(
                rfc5987Name != null && !rfc5987Name.isEmpty() ? rfc5987Name : guessedName);
        if (safeFilename == null) {
            safeFilename = "download.bin";
        }

        DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null) {
            openExternalDownloadIfSafe(uri);
            return;
        }

        String cookie = null;
        try {
            cookie = CookieManager.getInstance().getCookie(url);
        } catch (Exception ignored) {
        }

        try {
            DownloadManager.Request req = buildDownloadRequest(
                    uri, userAgent, cookie, mimeType, safeFilename);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeFilename);
            dm.enqueue(req);
            toast("已开始下载，完成后见通知栏");
        } catch (SecurityException se) {
            Log.w(TAG, "Public Downloads destination denied; using app Downloads", se);
            try {
                DownloadManager.Request fallbackReq = buildDownloadRequest(
                        uri, userAgent, cookie, mimeType, safeFilename);
                fallbackReq.setDestinationInExternalFilesDir(
                        MainActivity.this, Environment.DIRECTORY_DOWNLOADS, safeFilename);
                dm.enqueue(fallbackReq);
                toast("已开始下载，完成后见通知栏");
            } catch (Exception e2) {
                Log.e(TAG, "DownloadManager fallback failed", e2);
                openExternalDownloadIfSafe(uri);
            }
        } catch (Exception e) {
            Log.e(TAG, "DownloadManager enqueue failed", e);
            openExternalDownloadIfSafe(uri);
        }
    }

    private DownloadManager.Request buildDownloadRequest(Uri uri, String userAgent, String cookie,
                                                         String mimeType, String title) {
        DownloadManager.Request req = new DownloadManager.Request(uri);
        if (userAgent != null && !userAgent.trim().isEmpty()) {
            req.addRequestHeader("User-Agent", userAgent.trim());
        }
        if (cookie != null && !cookie.isEmpty()) {
            req.addRequestHeader("Cookie", cookie);
        }
        if (mimeType != null && !mimeType.trim().isEmpty()) {
            req.setMimeType(mimeType.trim());
        }
        req.setTitle(title);
        req.setDescription("桌面直传下载");
        req.setNotificationVisibility(
                DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        req.setAllowedOverMetered(true);
        req.setAllowedOverRoaming(true);
        return req;
    }

    private void openExternalDownloadIfSafe(Uri uri) {
        String scheme = uri == null || uri.getScheme() == null
                ? ""
                : uri.getScheme().toLowerCase(Locale.US);
        if (!"https".equals(scheme) && !"http".equals(scheme)) {
            toast("已拦截不安全的下载链接");
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, uri);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            toast("没有能打开此下载链接的应用");
        }
    }

    private static String extractRfc5987FileName(String contentDisposition) {
        if (contentDisposition == null || contentDisposition.isEmpty()) {
            return null;
        }
        String lower = contentDisposition.toLowerCase(Locale.US);
        int idx = lower.indexOf("filename*=");
        if (idx < 0) {
            return null;
        }
        String tail = contentDisposition.substring(idx + "filename*=".length()).trim();
        int semi = tail.indexOf(';');
        if (semi >= 0) {
            tail = tail.substring(0, semi).trim();
        }
        if (tail.startsWith("\"") && tail.endsWith("\"") && tail.length() >= 2) {
            tail = tail.substring(1, tail.length() - 1);
        }
        int tick = tail.indexOf("''");
        if (tick >= 0) {
            tail = tail.substring(tick + 2);
        }
        if (tail.isEmpty()) {
            return null;
        }
        try {
            return Uri.decode(tail);
        } catch (Exception e) {
            return null;
        }
    }

    private void configureServiceWorkerInterception() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return;
        }
        try {
            ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                    return interceptShareRequest(request);
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "ServiceWorkerClient setup skipped", t);
        }
    }

    private boolean handleNavigationUri(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);

        if (SETUP_SCHEME.equals(scheme)) {
            handleSetupCommandUri(uri);
            return true;
        }
        if (isPairDeepLink(uri)) {
            handlePairDeepLink(uri, null);
            return true;
        }
        if ("about".equals(scheme) || "blob".equals(scheme)
                || "data".equals(scheme) || "javascript".equals(scheme)) {
            return false;
        }
        if (!showingSetupPage && !showingErrorPage && isSameServerOrigin(uri, currentServerUrl)) {
            return false;
        }
        try {
            Intent external = new Intent(Intent.ACTION_VIEW, uri);
            external.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(external);
        } catch (Exception e) {
            Log.w(TAG, "Cannot open external uri: " + uri, e);
            toast("没有能打开此链接的应用");
        }
        return true;
    }

    // ---------------------------------------------------------------- JS Bridge

    private final class DesktopDropNativeBridge {

        @JavascriptInterface
        public String consumePendingShareJson() {
            synchronized (shareLock) {
                String payload = pendingShareJson;
                pendingShareJson = null;
                return payload;
            }
        }

        @JavascriptInterface
        public void openServerSetup() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    showSetupScreen(currentServerUrl, null, null);
                }
            });
        }

        @JavascriptInterface
        public String getServerUrl() {
            String url = currentServerUrl;
            return url == null ? "" : url;
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                JSONObject info = new JSONObject();
                info.put("versionName", getLocalVersionName());
                info.put("versionCode", getLocalVersionCode());
                return info.toString();
            } catch (JSONException e) {
                return "{\"versionName\":\"1.3.1\",\"versionCode\":4}";
            }
        }

        @JavascriptInterface
        public void checkForUpdate() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    checkForAppUpdate(true);
                }
            });
        }

        @JavascriptInterface
        public void setThemeMode(final String resolvedMode) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    boolean dark = "dark".equalsIgnoreCase(safeTrim(resolvedMode));
                    applyThemeAppearance(dark);
                }
            });
        }
    }

    // ---------------------------------------------------------------- In-App APK Auto-Update

    private long getLocalVersionCode() {
        try {
            PackageManager pm = getPackageManager();
            PackageInfo pi = pm.getPackageInfo(getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return pi.getLongVersionCode();
            }
            @SuppressWarnings("deprecation")
            long legacyCode = pi.versionCode;
            return legacyCode;
        } catch (Exception e) {
            return 0L;
        }
    }

    private String getLocalVersionName() {
        try {
            PackageManager pm = getPackageManager();
            PackageInfo pi = pm.getPackageInfo(getPackageName(), 0);
            return pi.versionName == null ? "1.3.1" : pi.versionName;
        } catch (Exception e) {
            return "1.3.1";
        }
    }

    private long readSkippedUpdateCode() {
        try {
            return getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .getLong(KEY_SKIPPED_UPDATE_CODE, 0L);
        } catch (Exception e) {
            return 0L;
        }
    }

    private void saveSkippedUpdateCode(long code) {
        try {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putLong(KEY_SKIPPED_UPDATE_CODE, code)
                    .apply();
        } catch (Exception ignored) {
        }
    }

    private void checkForAppUpdate(final boolean manual) {
        final String serverUrl = currentServerUrl;
        if (serverUrl == null || serverUrl.isEmpty()) {
            if (manual) {
                toast("请先配置服务器地址");
            }
            return;
        }
        if (!updateCheckRunning.compareAndSet(false, true)) {
            if (manual) {
                toast("正在检查或下载更新…");
            }
            return;
        }
        if (manual) {
            toast("正在检查手机端更新…");
        }

        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    String manifestUrl = serverUrl + UPDATE_MANIFEST_PATH + "?t=" + System.currentTimeMillis();
                    String body = fetchHttpsText(manifestUrl, 256 * 1024);
                    JSONObject json = new JSONObject(body);

                    final long remoteCode = json.optLong("versionCode", 0L);
                    final String remoteName = safeTrim(json.optString("versionName", ""));
                    final String rawApkUrl = safeTrim(json.optString("apkUrl", ""));
                    final String expectedSha256 = safeTrim(json.optString("sha256", "")).toLowerCase(Locale.US);
                    final String notes = safeTrim(json.optString("notes", ""));

                    final long localCode = getLocalVersionCode();
                    final String localName = getLocalVersionName();
                    if (remoteCode <= localCode || rawApkUrl.isEmpty()) {
                        if (manual) {
                            toast("当前已是最新版本 v" + localName);
                        }
                        return;
                    }

                    if (!manual && remoteCode <= readSkippedUpdateCode()) {
                        return;
                    }

                    final String resolvedApkUrl = resolveUpdateApkUrl(serverUrl, rawApkUrl);
                    if (resolvedApkUrl == null) {
                        if (manual) {
                            toast("更新地址无效（仅支持同源或 HTTPS）");
                        }
                        return;
                    }

                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (isFinishing() || isDestroyed()) {
                                return;
                            }
                            showUpdateAvailableDialog(remoteCode, remoteName, notes, resolvedApkUrl, expectedSha256, manual);
                        }
                    });
                } catch (Exception e) {
                    Log.w(TAG, "checkForAppUpdate failed", e);
                    if (manual) {
                        toast("检查更新失败，请确认网络畅通");
                    }
                } finally {
                    updateCheckRunning.set(false);
                }
            }
        }, "dd-update-check").start();
    }

    private String resolveUpdateApkUrl(String serverUrl, String rawUrl) {
        try {
            URI base = new URI(serverUrl + "/");
            URI resolved = base.resolve(rawUrl).normalize();
            if (!"https".equalsIgnoreCase(resolved.getScheme())) {
                return null;
            }
            if (resolved.getUserInfo() != null && !resolved.getUserInfo().isEmpty()) {
                return null;
            }
            return resolved.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private String fetchHttpsText(String urlStr, int maxBytes) throws IOException {
        HttpURLConnection conn = null;
        InputStream in = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(10000);
            conn.setUseCaches(false);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("User-Agent", "DesktopDropAndroid/" + getLocalVersionName());
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("HTTP " + code);
            }
            in = conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) {
                    throw new IOException("Manifest too large");
                }
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            closeQuietly(in);
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private void showUpdateAvailableDialog(final long remoteCode, final String remoteName,
                                           final String notes, final String apkUrl,
                                           final String expectedSha256, boolean manual) {
        String title = remoteName.isEmpty()
                ? "发现手机端新版本"
                : "发现新版本 v" + remoteName;
        String msg = notes.isEmpty()
                ? "检测到手机端新版本，点击「立即更新」将后台校验安装包并拉起安装。"
                : notes;

        AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                .setTitle(title)
                .setMessage(msg)
                .setPositiveButton("立即更新", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        downloadAndInstallApk(apkUrl, expectedSha256);
                    }
                })
                .setNegativeButton("稍后再说", null);

        if (!manual) {
            builder.setNeutralButton("跳过此版本", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface dialog, int which) {
                    saveSkippedUpdateCode(remoteCode);
                }
            });
        }
        builder.show();
    }

    private void downloadAndInstallApk(final String apkUrl, final String expectedSha256) {
        if (!updateCheckRunning.compareAndSet(false, true)) {
            toast("正在下载更新，请稍候…");
            return;
        }
        toast("正在下载并校验更新包…");

        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                InputStream in = null;
                FileOutputStream fos = null;
                File partFile = null;
                try {
                    File updatesDir = new File(getCacheDir(), "updates");
                    if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                        throw new IOException("Cannot create updates cache dir");
                    }
                    partFile = new File(updatesDir, UPDATE_APK_FILENAME + ".part");
                    final File finalFile = new File(updatesDir, UPDATE_APK_FILENAME);
                    if (partFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                    }

                    URL url = new URL(apkUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("GET");
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(20000);
                    conn.setUseCaches(false);
                    conn.setRequestProperty("User-Agent", "DesktopDropAndroid/" + getLocalVersionName());
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        throw new IOException("HTTP " + code);
                    }

                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    in = conn.getInputStream();
                    fos = new FileOutputStream(partFile);
                    byte[] buf = new byte[16384];
                    long total = 0L;
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        total += n;
                        if (total > MAX_UPDATE_APK_BYTES) {
                            throw new IOException("APK exceeds safety limit");
                        }
                        digest.update(buf, 0, n);
                        fos.write(buf, 0, n);
                    }
                    fos.getFD().sync();
                    fos.close();
                    fos = null;

                    if (total <= 0L) {
                        throw new IOException("Empty APK file");
                    }

                    if (!expectedSha256.isEmpty()) {
                        byte[] hashBytes = digest.digest();
                        StringBuilder hex = new StringBuilder(hashBytes.length * 2);
                        for (byte b : hashBytes) {
                            hex.append(Character.forDigit((b >> 4) & 0xF, 16));
                            hex.append(Character.forDigit(b & 0xF, 16));
                        }
                        if (!expectedSha256.equalsIgnoreCase(hex.toString())) {
                            throw new IOException("SHA-256 mismatch");
                        }
                    }

                    if (finalFile.exists() && !finalFile.delete()) {
                        Log.w(TAG, "Could not remove old cached APK");
                    }
                    if (!partFile.renameTo(finalFile)) {
                        throw new IOException("Failed to finalize update APK");
                    }

                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            triggerApkInstall(finalFile);
                        }
                    });
                } catch (Exception e) {
                    Log.e(TAG, "downloadAndInstallApk failed", e);
                    if (partFile != null && partFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                    }
                    toast("更新包下载或校验失败，请稍后重试");
                } finally {
                    closeQuietly(in);
                    if (fos != null) {
                        try {
                            fos.close();
                        } catch (IOException ignored) {
                        }
                    }
                    if (conn != null) {
                        conn.disconnect();
                    }
                    updateCheckRunning.set(false);
                }
            }
        }, "dd-update-download").start();
    }

    private void triggerApkInstall(final File apkFile) {
        if (isFinishing() || isDestroyed() || apkFile == null || !apkFile.isFile()) {
            return;
        }
        pendingInstallApk = apkFile;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(MainActivity.this)
                    .setTitle("需要开启安装权限")
                    .setMessage("请允许「桌面直传」安装更新包，开启后将自动继续安装。")
                    .setPositiveButton("去开启", new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            try {
                                Intent intent = new Intent(
                                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                        Uri.parse("package:" + getPackageName()));
                                startActivityForResult(intent, REQ_UNKNOWN_SOURCES);
                            } catch (Exception e) {
                                toast("请在系统设置中允许本应用安装未知应用");
                            }
                        }
                    })
                    .setNegativeButton("取消", null)
                    .show();
            return;
        }

        launchApkInstallerIntent(apkFile);
    }

    private void launchApkInstallerIntent(File apkFile) {
        try {
            Uri uri = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                    ? ApkFileProvider.buildUri(this, apkFile)
                    : Uri.fromFile(apkFile);
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(uri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(installIntent);
        } catch (Exception e) {
            Log.e(TAG, "launchApkInstallerIntent failed", e);
            toast("无法拉起系统安装界面，请稍后重试");
        }
    }

    private boolean hasPendingShare() {
        synchronized (shareLock) {
            return pendingShareJson != null && !pendingShareJson.isEmpty();
        }
    }

    private void dispatchNativeShareEvent() {
        if (webView == null) {
            return;
        }
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView != null && !showingSetupPage && !showingErrorPage) {
                    webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('desktopdrop:native-share'));",
                            null);
                }
            }
        });
    }

    // ---------------------------------------------------------------- Share Sheet + Zero-OOM Streaming

    private boolean enqueueIncomingShare(Intent intent) {
        String subject = safeTrim(intent.getStringExtra(Intent.EXTRA_SUBJECT));
        String text = safeTrim(intent.getStringExtra(Intent.EXTRA_TEXT));

        if (text.isEmpty() && intent.getClipData() != null) {
            ClipData clip = intent.getClipData();
            for (int i = 0; i < clip.getItemCount(); i++) {
                CharSequence cs = clip.getItemAt(i).getText();
                if (cs != null && cs.toString().trim().length() > 0) {
                    text = cs.toString().trim();
                    break;
                }
            }
        }

        Set<Uri> uris = collectShareStreamUris(intent);
        List<SharedFile> resolvedFiles = new ArrayList<>();
        String intentMimeHint = Intent.ACTION_SEND.equals(intent.getAction()) ? intent.getType() : null;

        int index = 0;
        for (Uri uri : uris) {
            SharedFile resolved = resolveSharedFile(uri, index, intentMimeHint);
            if (resolved != null) {
                resolvedFiles.add(resolved);
            }
            index++;
        }

        if (subject.isEmpty() && text.isEmpty() && resolvedFiles.isEmpty()) {
            return false;
        }

        String nonce = generateHexNonce(16);
        if (!resolvedFiles.isEmpty()) {
            activeShareSessions.put(nonce, new ShareSession(Collections.unmodifiableList(resolvedFiles)));
        }

        try {
            JSONObject payload = new JSONObject();
            payload.put("title", subject);
            payload.put("text", text);
            JSONArray filesJson = new JSONArray();
            for (int i = 0; i < resolvedFiles.size(); i++) {
                SharedFile file = resolvedFiles.get(i);
                JSONObject item = new JSONObject();
                item.put("name", file.name);
                item.put("type", file.mimeType);
                item.put("size", file.size);
                item.put("url", SHARE_PATH_PREFIX + nonce + "/" + i);
                filesJson.put(item);
            }
            payload.put("files", filesJson);

            synchronized (shareLock) {
                pendingShareJson = payload.toString();
            }
            return true;
        } catch (JSONException e) {
            Log.e(TAG, "Failed to serialize share payload", e);
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private Set<Uri> collectShareStreamUris(Intent intent) {
        Set<Uri> uris = new LinkedHashSet<>();
        String action = intent.getAction();

        if (Intent.ACTION_SEND.equals(action)) {
            Uri single;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                single = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            }
            if (isContentUri(single)) {
                uris.add(single);
            }
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            }
            if (list != null) {
                for (Uri u : list) {
                    if (isContentUri(u)) {
                        uris.add(u);
                    }
                }
            }
        }

        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri clipUri = clip.getItemAt(i).getUri();
                if (isContentUri(clipUri)) {
                    uris.add(clipUri);
                }
            }
        }
        return uris;
    }

    private static boolean isContentUri(Uri uri) {
        return uri != null && ContentResolver.SCHEME_CONTENT.equalsIgnoreCase(uri.getScheme());
    }

    private SharedFile resolveSharedFile(Uri uri, int index, String intentMimeHint) {
        ContentResolver resolver = getContentResolver();
        String displayName = null;
        long size = -1L;

        Cursor cursor = null;
        try {
            cursor = resolver.query(
                    uri,
                    new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
                    null,
                    null,
                    null);
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    displayName = cursor.getString(nameIdx);
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    long reported = cursor.getLong(sizeIdx);
                    if (reported > 0) {
                        size = reported;
                    }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "OpenableColumns query failed for " + uri, e);
        } finally {
            if (cursor != null) {
                try {
                    cursor.close();
                } catch (Exception ignored) {
                }
            }
        }

        if (size <= 0) {
            AssetFileDescriptor afd = null;
            try {
                afd = resolver.openAssetFileDescriptor(uri, "r");
                if (afd != null && afd.getLength() > 0) {
                    size = afd.getLength();
                }
            } catch (Exception e) {
                Log.w(TAG, "openAssetFileDescriptor failed for " + uri, e);
            } finally {
                if (afd != null) {
                    try {
                        afd.close();
                    } catch (IOException ignored) {
                    }
                }
            }
        }

        if (size <= 0) {
            size = measureStreamSizeSafely(resolver, uri);
        }

        String mimeType = resolveMimeType(resolver, uri, displayName, intentMimeHint);
        String cleanName = sanitizeFileName(displayName);
        if (cleanName == null) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            String suffix = (ext != null && !ext.isEmpty()) ? "." + ext : "";
            cleanName = "shared_" + (index + 1) + suffix;
        } else if (!cleanName.contains(".")) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            if (ext != null && !ext.isEmpty()) {
                cleanName = cleanName + "." + ext;
            }
        }

        return new SharedFile(uri, cleanName, mimeType, Math.max(0L, size));
    }

    private long measureStreamSizeSafely(ContentResolver resolver, Uri uri) {
        InputStream in = null;
        try {
            in = resolver.openInputStream(uri);
            if (in == null) {
                return 0L;
            }
            byte[] buf = new byte[65536];
            long total = 0L;
            while (total < MAX_UNKNOWN_SIZE_PROBE_BYTES) {
                int n = in.read(buf);
                if (n < 0) {
                    break;
                }
                total += n;
            }
            return total;
        } catch (Exception e) {
            Log.w(TAG, "measureStreamSizeSafely failed for " + uri, e);
            return 0L;
        } finally {
            closeQuietly(in);
        }
    }

    private String resolveMimeType(ContentResolver resolver, Uri uri, String name, String intentHint) {
        String mime = null;
        try {
            mime = resolver.getType(uri);
        } catch (Exception ignored) {
        }
        if (isGenericOrEmptyMime(mime) && intentHint != null && !intentHint.contains("*")) {
            mime = intentHint;
        }
        if (isGenericOrEmptyMime(mime) && name != null) {
            int dot = name.lastIndexOf('.');
            if (dot >= 0 && dot < name.length() - 1) {
                String ext = name.substring(dot + 1).toLowerCase(Locale.US);
                String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (guessed != null && !guessed.isEmpty()) {
                    mime = guessed;
                }
            }
        }
        return (mime == null || mime.trim().isEmpty()) ? "application/octet-stream" : mime.trim();
    }

    private static boolean isGenericOrEmptyMime(String mime) {
        return mime == null || mime.trim().isEmpty()
                || "application/octet-stream".equalsIgnoreCase(mime.trim())
                || "*/*".equals(mime.trim());
    }

    private WebResourceResponse interceptShareRequest(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) {
            return null;
        }
        Uri uri = request.getUrl();
        String path = uri.getPath();
        if (path == null || !path.startsWith(SHARE_PATH_PREFIX)) {
            return null;
        }
        String server = currentServerUrl;
        if (!isSameServerOrigin(uri, server)) {
            return null;
        }

        String method = request.getMethod() == null ? "GET" : request.getMethod().toUpperCase(Locale.US);
        if ("OPTIONS".equals(method)) {
            Map<String, String> corsHeaders = new HashMap<>();
            corsHeaders.put("Access-Control-Allow-Origin", server);
            corsHeaders.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
            corsHeaders.put("Cache-Control", "no-store");
            return new WebResourceResponse("text/plain", "utf-8", 204, "No Content",
                    corsHeaders, new ByteArrayInputStream(new byte[0]));
        }
        if (!"GET".equals(method) && !"HEAD".equals(method)) {
            return errorResponse(405, "Method Not Allowed", server);
        }

        String tail = path.substring(SHARE_PATH_PREFIX.length());
        String[] parts = tail.split("/", -1);
        if (parts.length != 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            return errorResponse(404, "Not Found", server);
        }

        ShareSession session = activeShareSessions.get(parts[0]);
        if (session == null) {
            return errorResponse(404, "Not Found", server);
        }

        int fileIndex;
        try {
            fileIndex = Integer.parseInt(parts[1]);
        } catch (NumberFormatException e) {
            return errorResponse(404, "Not Found", server);
        }
        if (fileIndex < 0 || fileIndex >= session.files.size()) {
            return errorResponse(404, "Not Found", server);
        }

        SharedFile file = session.files.get(fileIndex);

        long start = 0L;
        long end = file.size;
        String startParam = uri.getQueryParameter("start");
        String endParam = uri.getQueryParameter("end");
        try {
            if (startParam != null && !startParam.isEmpty()) {
                start = Long.parseLong(startParam);
                if (start < 0) {
                    return errorResponse(400, "Bad Request", server);
                }
            }
            if (endParam != null && !endParam.isEmpty()) {
                end = Long.parseLong(endParam);
                if (end < 0) {
                    return errorResponse(400, "Bad Request", server);
                }
            }
        } catch (NumberFormatException e) {
            return errorResponse(400, "Bad Request", server);
        }

        if (start > file.size) {
            start = file.size;
        }
        if (end > file.size) {
            end = file.size;
        }
        if (end < start) {
            end = start;
        }
        long sliceLength = end - start;

        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Content-Length", String.valueOf(sliceLength));
        headers.put("Access-Control-Allow-Origin", server);
        headers.put("X-Content-Type-Options", "nosniff");

        if ("HEAD".equals(method) || sliceLength == 0L) {
            return new WebResourceResponse(file.mimeType, null, 200, "OK",
                    headers, new ByteArrayInputStream(new byte[0]));
        }

        InputStream raw = null;
        try {
            raw = getContentResolver().openInputStream(file.uri);
            if (raw == null) {
                return errorResponse(404, "Not Found", server);
            }
            skipFully(raw, start);
            InputStream bounded = new BoundedInputStream(raw, sliceLength);
            return new WebResourceResponse(file.mimeType, null, 200, "OK", headers, bounded);
        } catch (SecurityException e) {
            Log.e(TAG, "Permission lost reading shared URI: " + file.uri, e);
            closeQuietly(raw);
            return errorResponse(403, "Forbidden", server);
        } catch (IOException e) {
            Log.e(TAG, "IO error streaming shared URI: " + file.uri, e);
            closeQuietly(raw);
            return errorResponse(500, "Internal Server Error", server);
        }
    }

    private static WebResourceResponse errorResponse(int code, String reason, String origin) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        if (origin != null && !origin.isEmpty()) {
            headers.put("Access-Control-Allow-Origin", origin);
        }
        return new WebResourceResponse("text/plain", "utf-8", code, reason,
                headers, new ByteArrayInputStream(new byte[0]));
    }

    private static void skipFully(InputStream in, long bytesToSkip) throws IOException {
        long remaining = bytesToSkip;
        byte[] discard = null;
        while (remaining > 0) {
            long skipped = in.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
                continue;
            }
            if (discard == null) {
                discard = new byte[16384];
            }
            int toRead = (int) Math.min(discard.length, remaining);
            int read = in.read(discard, 0, toRead);
            if (read < 0) {
                break;
            }
            remaining -= read;
        }
    }

    private static final class ShareSession {
        final List<SharedFile> files;

        ShareSession(List<SharedFile> files) {
            this.files = files;
        }
    }

    private static final class SharedFile {
        final Uri uri;
        final String name;
        final String mimeType;
        final long size;

        SharedFile(Uri uri, String name, String mimeType, long size) {
            this.uri = uri;
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
        }
    }

    private static final class BoundedInputStream extends InputStream {
        private final InputStream delegate;
        private long remaining;

        BoundedInputStream(InputStream delegate, long maxBytes) {
            this.delegate = delegate;
            this.remaining = Math.max(0L, maxBytes);
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0L) {
                return -1;
            }
            int b = delegate.read();
            if (b >= 0) {
                remaining--;
            }
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (b == null) {
                throw new NullPointerException();
            }
            if (off < 0 || len < 0 || len > b.length - off) {
                throw new IndexOutOfBoundsException();
            }
            if (len == 0) {
                return 0;
            }
            if (remaining <= 0L) {
                return -1;
            }
            int toRead = (int) Math.min(len, remaining);
            int n = delegate.read(b, off, toRead);
            if (n > 0) {
                remaining -= n;
            }
            return n;
        }

        @Override
        public long skip(long n) throws IOException {
            if (n <= 0L || remaining <= 0L) {
                return 0L;
            }
            long skipped = delegate.skip(Math.min(n, remaining));
            if (skipped > 0L) {
                remaining -= skipped;
            }
            return skipped;
        }

        @Override
        public int available() throws IOException {
            int avail = delegate.available();
            return (int) Math.min(avail, remaining);
        }

        @Override
        public void close() throws IOException {
            delegate.close();
        }
    }

    // ---------------------------------------------------------------- file chooser

    private Intent buildFileChooserIntent(WebChromeClient.FileChooserParams params) {
        boolean multiple = false;
        List<String> mimeTypes = new ArrayList<>();
        if (params != null) {
            multiple = params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
            String[] accept = params.getAcceptTypes();
            if (accept != null) {
                for (String raw : accept) {
                    if (raw == null) {
                        continue;
                    }
                    String t = raw.trim().toLowerCase(Locale.US);
                    if (!t.isEmpty() && !mimeTypes.contains(t)) {
                        mimeTypes.add(t);
                    }
                }
            }
        }

        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        if (mimeTypes.size() == 1 && mimeTypes.get(0).contains("/")) {
            intent.setType(mimeTypes.get(0));
        } else if (!mimeTypes.isEmpty()) {
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
        } else {
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*"});
        }
        if (multiple) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        return intent;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_UNKNOWN_SOURCES) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && getPackageManager().canRequestPackageInstalls()
                    && pendingInstallApk != null
                    && pendingInstallApk.isFile()) {
                launchApkInstallerIntent(pendingInstallApk);
            } else {
                toast("未获得安装权限，可在系统设置开启后重试");
            }
            return;
        }
        if (requestCode != REQ_FILE_CHOOSER) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        if (fileChooserCallback == null) {
            return;
        }
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                results = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) {
                    results[i] = clip.getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            }
        }
        fileChooserCallback.onReceiveValue(results);
        fileChooserCallback = null;
    }

    // ---------------------------------------------------------------- UI & utility helpers

    private boolean isSystemDarkMode() {
        int nightFlags = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return nightFlags == Configuration.UI_MODE_NIGHT_YES;
    }

    private void applyThemeAppearance(boolean dark) {
        int bg = dark ? BG_WARM_CHARCOAL : BG_WARM_WHITE;
        applyWindowChrome(bg, !dark);
        if (webView != null) {
            webView.setBackgroundColor(bg);
        }
    }

    @SuppressLint("InlinedApi")
    private void applyWindowChrome(int bg, boolean lightIcons) {
        Window window = getWindow();
        window.setBackgroundDrawable(new ColorDrawable(bg));
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(bg);
        window.setNavigationBarColor(bg);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(lightIcons ? mask : 0, mask);
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            int flags = 0;
            if (lightIcons) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            }
            window.getDecorView().setSystemUiVisibility(flags);
        }
    }

    private String generateHexNonce(int numBytes) {
        byte[] bytes = new byte[numBytes];
        secureRandom.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(numBytes * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    private static String safeTrim(String s) {
        return s == null ? "" : s.trim();
    }

    private static String sanitizeFileName(String raw) {
        if (raw == null) {
            return null;
        }
        String name = raw.trim();
        if (name.isEmpty()) {
            return null;
        }
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0 && slash < name.length() - 1) {
            name = name.substring(slash + 1);
        }
        StringBuilder sb = new StringBuilder(name.length());
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>'
                    || c == '|' || c == '\n' || c == '\r' || c == '\t' || c == 0) {
                sb.append('_');
            } else {
                sb.append(c);
            }
        }
        String cleaned = sb.toString().trim();
        if (cleaned.isEmpty() || ".".equals(cleaned) || "..".equals(cleaned)) {
            return null;
        }
        if (cleaned.length() > 140) {
            cleaned = cleaned.substring(0, 140);
        }
        return cleaned;
    }

    private static String escapeHtml(String raw) {
        if (raw == null) {
            return "";
        }
        return raw.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;");
    }

    private static String escapeHtmlAttr(String raw) {
        return escapeHtml(raw)
                .replace("'", "&#39;")
                .replace("\"", "&quot;");
    }

    private static void closeQuietly(InputStream in) {
        if (in != null) {
            try {
                in.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void toast(final String message) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Toast.makeText(getApplicationContext(), message, Toast.LENGTH_LONG).show();
                } catch (Exception e) {
                    Log.w(TAG, "toast failed", e);
                }
            }
        });
    }
}
