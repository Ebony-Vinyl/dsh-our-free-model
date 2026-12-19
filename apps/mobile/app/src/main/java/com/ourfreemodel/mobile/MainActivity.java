package com.ourfreemodel.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final String PREFS_NAME = "ofm_mobile";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_LAST_URL = "last_server_url";
    private static final String ASSET_SETUP_URL = "file:///android_asset/setup.html";
    private static final String BRIDGE_NAME = "OfmHost";
    private static final int MAX_URL_LENGTH = 2048;
    private static final int REQUEST_FILE_PERMISSION = 4101;
    private static final int REQUEST_AUDIO_PERMISSION = 4102;
    private static final int REQUEST_FILE_CHOOSER = 4103;

    private WebView webView;
    private SharedPreferences preferences;
    private String currentServerUrl;
    private volatile boolean showingSetup;
    private boolean bridgeAttached;
    private boolean clearHistoryOnNextFinish;
    private long suppressMainFrameErrorsUntil;
    private String pendingMainFrameUrl;

    private ValueCallback<Uri[]> filePathCallback;
    private WebChromeClient.FileChooserParams pendingFileChooserParams;
    private PermissionRequest pendingPermissionRequest;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        preferences = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        webView = findViewById(R.id.web_view);
        applySurfaceColors();
        configureWebView();

        String savedServer = normalizeServerUrl(preferences.getString(KEY_SERVER_URL, null));
        if (savedServer != null) {
            preferences.edit().putString(KEY_SERVER_URL, savedServer).apply();
            loadRemote(savedServer);
        } else {
            preferences.edit().remove(KEY_SERVER_URL).apply();
            loadSetup(false);
        }
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setSafeBrowsingEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, false);

        webView.setWebViewClient(new OfmWebViewClient());
        webView.setWebChromeClient(new OfmWebChromeClient());
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) ->
                handleDownload(url));
    }

    private void attachBridge() {
        if (!bridgeAttached) {
            webView.addJavascriptInterface(new OfmHost(), BRIDGE_NAME);
            bridgeAttached = true;
        }
    }

    private void detachBridge() {
        if (bridgeAttached) {
            webView.removeJavascriptInterface(BRIDGE_NAME);
            bridgeAttached = false;
        }
    }

    private void loadRemote(String serverUrl) {
        String normalized = normalizeServerUrl(serverUrl);
        if (webView == null) {
            return;
        }
        if (normalized == null) {
            loadSetup(false);
            return;
        }

        currentServerUrl = normalized;
        showingSetup = false;
        pendingMainFrameUrl = null;
        preferences.edit()
                .putString(KEY_SERVER_URL, normalized)
                .putString(KEY_LAST_URL, normalized)
                .apply();

        detachBridge();
        webView.getSettings().setAllowFileAccess(false);
        webView.clearHistory();
        clearHistoryOnNextFinish = true;
        webView.loadUrl(normalized + "/mobile");
    }

    private void loadSetup(boolean failed) {
        if (webView == null) {
            return;
        }

        showingSetup = true;
        pendingMainFrameUrl = null;
        attachBridge();
        webView.getSettings().setAllowFileAccess(true);
        webView.clearHistory();
        clearHistoryOnNextFinish = true;
        webView.loadUrl(buildSetupUrl(failed));
    }

    private String buildSetupUrl(boolean failed) {
        StringBuilder builder = new StringBuilder(ASSET_SETUP_URL);
        boolean hasQuery = false;
        if (failed) {
            builder.append("?failed=1");
            hasQuery = true;
        }

        String lastUrl = normalizeServerUrl(preferences.getString(KEY_LAST_URL, null));
        if (lastUrl != null) {
            builder.append(hasQuery ? "&" : "?").append("url=").append(Uri.encode(lastUrl));
        }
        return builder.toString();
    }

    private void handleMainFrameFailure() {
        if (showingSetup || SystemClock.uptimeMillis() < suppressMainFrameErrorsUntil) {
            return;
        }
        loadSetup(true);
    }

    private boolean isTrustedServerUrl(String url) {
        if (currentServerUrl == null || url == null) {
            return false;
        }
        Uri server = Uri.parse(currentServerUrl);
        Uri target = Uri.parse(url);
        if (!isSameOrigin(server, target)) {
            return false;
        }
        String basePath = server.getPath();
        String targetPath = target.getPath();
        if (basePath == null || basePath.isEmpty()) {
            return true;
        }
        if (targetPath == null) {
            return false;
        }
        return targetPath.equals(basePath) || targetPath.startsWith(basePath + "/");
    }

    private boolean isTrustedOrigin(Uri origin) {
        if (currentServerUrl == null || origin == null) {
            return false;
        }
        return isSameOrigin(Uri.parse(currentServerUrl), origin);
    }

    private boolean isSameOrigin(Uri first, Uri second) {
        String firstScheme = first.getScheme();
        String secondScheme = second.getScheme();
        String firstHost = first.getHost();
        String secondHost = second.getHost();
        if (firstScheme == null || secondScheme == null || firstHost == null || secondHost == null) {
            return false;
        }
        return firstScheme.equalsIgnoreCase(secondScheme)
                && firstHost.equalsIgnoreCase(secondHost)
                && effectivePort(first) == effectivePort(second);
    }

    private int effectivePort(Uri uri) {
        int port = uri.getPort();
        if (port != -1) {
            return port;
        }
        if ("https".equalsIgnoreCase(uri.getScheme())) {
            return 443;
        }
        if ("http".equalsIgnoreCase(uri.getScheme())) {
            return 80;
        }
        return -1;
    }

    private String normalizeServerUrl(String rawUrl) {
        String value = rawUrl == null ? "" : rawUrl.trim();
        if (value.isEmpty() || value.length() > MAX_URL_LENGTH || value.contains("?")
                || value.contains("#") || hasUnsafeCharacters(value)) {
            return null;
        }

        int schemeEnd = value.indexOf("://");
        if (schemeEnd <= 0) {
            return null;
        }
        String scheme = value.substring(0, schemeEnd).toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            return null;
        }

        int authorityStart = schemeEnd + 3;
        int pathStart = value.indexOf('/', authorityStart);
        String rawAuthority = pathStart == -1
                ? value.substring(authorityStart)
                : value.substring(authorityStart, pathStart);
        String path = pathStart == -1 ? "" : value.substring(pathStart);
        if (rawAuthority.isEmpty() || rawAuthority.contains("@")
                || rawAuthority.endsWith(":") || path.contains("\\")) {
            return null;
        }

        String host;
        int port = -1;
        if (rawAuthority.startsWith("[")) {
            int closingBracket = rawAuthority.indexOf(']');
            if (closingBracket <= 1) {
                return null;
            }
            host = rawAuthority.substring(1, closingBracket);
            if (closingBracket + 1 < rawAuthority.length()) {
                if (rawAuthority.charAt(closingBracket + 1) != ':') {
                    return null;
                }
                port = parsePort(rawAuthority.substring(closingBracket + 2));
            }
        } else {
            int colon = rawAuthority.indexOf(':');
            if (colon != rawAuthority.lastIndexOf(':')) {
                return null;
            }
            host = colon == -1 ? rawAuthority : rawAuthority.substring(0, colon);
            if (colon != -1) {
                port = parsePort(rawAuthority.substring(colon + 1));
            }
        }

        host = host.toLowerCase(Locale.ROOT);
        if (host.isEmpty() || host.contains("%") || host.endsWith(".")) {
            return null;
        }
        for (int index = 0; index < host.length(); index++) {
            char character = host.charAt(index);
            boolean allowed = (character >= 'a' && character <= 'z')
                    || (character >= '0' && character <= '9')
                    || character == '.' || character == '-' || character == ':';
            if (!allowed) {
                return null;
            }
        }

        if (port != -1 && (port < 1 || port > 65535)) {
            return null;
        }
        String authorityHost = host.contains(":") ? "[" + host + "]" : host;
        while (path.endsWith("/")) {
            path = path.substring(0, path.length() - 1);
        }

        StringBuilder normalized = new StringBuilder();
        normalized.append(scheme).append("://").append(authorityHost);
        if (port != -1) {
            normalized.append(':').append(port);
        }
        normalized.append(path);

        String result = normalized.toString();
        return result.length() <= MAX_URL_LENGTH ? result : null;
    }

    private int parsePort(String rawPort) {
        if (rawPort == null || rawPort.isEmpty() || rawPort.length() > 5) {
            return -2;
        }
        for (int index = 0; index < rawPort.length(); index++) {
            char character = rawPort.charAt(index);
            if (character < '0' || character > '9') {
                return -2;
            }
        }
        try {
            return Integer.parseInt(rawPort);
        } catch (NumberFormatException exception) {
            return -2;
        }
    }

    private boolean hasUnsafeCharacters(String value) {
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character <= 0x20 || character == 0x7f || Character.isWhitespace(character)) {
                return true;
            }
        }
        return false;
    }

    private boolean isSafeHttpUrl(String rawUrl) {
        String value = rawUrl == null ? "" : rawUrl.trim();
        if (value.isEmpty() || value.length() > MAX_URL_LENGTH || !hasSafeSchemePrefix(value)) {
            return false;
        }
        if (hasUnsafeCharacters(value)) {
            return false;
        }

        URI uri;
        try {
            uri = new URI(value);
        } catch (URISyntaxException exception) {
            return false;
        }

        String scheme = uri.getScheme();
        String host = uri.getHost();
        String rawAuthority = uri.getRawAuthority();
        if (scheme == null || host == null || host.isEmpty() || rawAuthority == null) {
            return false;
        }
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            return false;
        }
        if (uri.getRawUserInfo() != null || rawAuthority.contains("@") || rawAuthority.endsWith(":")) {
            return false;
        }

        int port = uri.getPort();
        return port == -1 || (port >= 1 && port <= 65535);
    }

    private boolean hasSafeSchemePrefix(String value) {
        int separator = value.indexOf("://");
        if (separator <= 0) {
            return false;
        }
        String scheme = value.substring(0, separator);
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    private void openExternalInBrowser(String url) {
        String safeUrl = isSafeHttpUrl(url) ? url.trim() : null;
        if (safeUrl == null) {
            return;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl));
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException exception) {
            shareUrl(safeUrl);
        }
    }

    private void handleDownload(String url) {
        if (!isSafeHttpUrl(url)) {
            return;
        }
        String safeUrl = url.trim();
        Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl));
        viewIntent.addCategory(Intent.CATEGORY_BROWSABLE);

        Intent shareIntent = new Intent(Intent.ACTION_SEND);
        shareIntent.setType("text/plain");
        shareIntent.putExtra(Intent.EXTRA_TEXT, safeUrl);

        Intent chooser = Intent.createChooser(viewIntent, getString(R.string.open_download));
        chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{shareIntent});
        try {
            startActivity(chooser);
        } catch (ActivityNotFoundException exception) {
            shareUrl(safeUrl);
        }
    }

    private void shareUrl(String url) {
        Intent shareIntent = new Intent(Intent.ACTION_SEND);
        shareIntent.setType("text/plain");
        shareIntent.putExtra(Intent.EXTRA_TEXT, url);
        try {
            startActivity(Intent.createChooser(shareIntent, getString(R.string.share_link)));
        } catch (ActivityNotFoundException exception) {
            Toast.makeText(this, R.string.no_handler, Toast.LENGTH_SHORT).show();
        }
    }

    private void launchFileChooser() {
        if (filePathCallback == null) {
            return;
        }
        WebChromeClient.FileChooserParams params = pendingFileChooserParams;
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");

        if (params != null) {
            if (params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }
            String[] mimeTypes = resolveMimeTypes(params.getAcceptTypes());
            if (mimeTypes.length == 1) {
                intent.setType(mimeTypes[0]);
            } else if (mimeTypes.length > 1) {
                intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes);
            }
        }

        try {
            startActivityForResult(
                    Intent.createChooser(intent, getString(R.string.choose_file)),
                    REQUEST_FILE_CHOOSER
            );
        } catch (ActivityNotFoundException exception) {
            cancelFileChooser();
            Toast.makeText(this, R.string.no_file_picker, Toast.LENGTH_SHORT).show();
        }
    }

    private String[] resolveMimeTypes(String[] acceptTypes) {
        if (acceptTypes == null || acceptTypes.length == 0) {
            return new String[0];
        }
        List<String> mimeTypes = new ArrayList<>();
        MimeTypeMap mimeTypeMap = MimeTypeMap.getSingleton();
        for (String acceptType : acceptTypes) {
            if (acceptType == null) {
                continue;
            }
            String value = acceptType.trim().toLowerCase(Locale.ROOT);
            if (value.isEmpty()) {
                continue;
            }
            if (value.startsWith(".")) {
                String mapped = mimeTypeMap.getMimeTypeFromExtension(value.substring(1));
                if (mapped != null && !mimeTypes.contains(mapped)) {
                    mimeTypes.add(mapped);
                }
            } else if (!mimeTypes.contains(value)) {
                mimeTypes.add(value);
            }
        }
        return mimeTypes.toArray(new String[0]);
    }

    private void cancelFileChooser() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        pendingFileChooserParams = null;
    }

    private String requiredMediaPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return Manifest.permission.READ_MEDIA_IMAGES;
        }
        return Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_FILE_CHOOSER) {
            return;
        }

        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clipData = data.getClipData();
            boolean multiple = pendingFileChooserParams != null
                    && pendingFileChooserParams.getMode()
                    == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
            if (multiple && clipData != null && clipData.getItemCount() > 0) {
                List<Uri> uris = new ArrayList<>();
                for (int index = 0; index < clipData.getItemCount(); index++) {
                    Uri uri = clipData.getItemAt(index).getUri();
                    if (uri != null) {
                        uris.add(uri);
                    }
                }
                if (!uris.isEmpty()) {
                    results = uris.toArray(new Uri[0]);
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            } else if (clipData != null && clipData.getItemCount() > 0) {
                Uri uri = clipData.getItemAt(0).getUri();
                if (uri != null) {
                    results = new Uri[]{uri};
                }
            }
        }

        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
        pendingFileChooserParams = null;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_AUDIO_PERMISSION) {
            PermissionRequest request = pendingPermissionRequest;
            pendingPermissionRequest = null;
            if (request == null) {
                return;
            }
            if (grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                request.deny();
            }
        } else if (requestCode == REQUEST_FILE_PERMISSION) {
            launchFileChooser();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private final class OfmWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) {
                return false;
            }
            return handleUrlLoading(view, request.getUrl());
        }

        @Override
        @SuppressWarnings("deprecation")
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return handleUrlLoading(view, Uri.parse(url));
        }

        private boolean handleUrlLoading(WebView view, Uri uri) {
            if (uri == null) {
                return true;
            }
            String url = uri.toString();
            if (showingSetup) {
                if (url.equals(ASSET_SETUP_URL) || url.startsWith(ASSET_SETUP_URL + "?")) {
                    return false;
                }
                if (isSafeHttpUrl(url)) {
                    openExternalInBrowser(url);
                }
                return true;
            }
            if (isTrustedServerUrl(url)) {
                return false;
            }
            if (isSafeHttpUrl(url)) {
                openExternalInBrowser(url);
            }
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            if (showingSetup) {
                pendingMainFrameUrl = null;
                return;
            }
            if (url == null) {
                return;
            }
            if (isTrustedServerUrl(url)) {
                pendingMainFrameUrl = url;
                return;
            }
            if (isSafeHttpUrl(url)) {
                suppressMainFrameErrorsUntil = SystemClock.uptimeMillis() + 1500;
                view.stopLoading();
                openExternalInBrowser(url);
            } else {
                view.stopLoading();
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (url != null && isTrustedServerUrl(url)) {
                pendingMainFrameUrl = null;
            }
            if (clearHistoryOnNextFinish && url != null) {
                boolean setupFinished = showingSetup && url.startsWith(ASSET_SETUP_URL);
                boolean remoteFinished = !showingSetup && isTrustedServerUrl(url);
                if (setupFinished || remoteFinished) {
                    view.clearHistory();
                    clearHistoryOnNextFinish = false;
                }
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request.isForMainFrame()) {
                handleMainFrameFailure();
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                        android.webkit.WebResourceResponse errorResponse) {
            super.onReceivedHttpError(view, request, errorResponse);
            if (request.isForMainFrame() && errorResponse.getStatusCode() >= 400) {
                handleMainFrameFailure();
            }
        }

        @Override
        public void onReceivedSslError(WebView view, android.webkit.SslErrorHandler handler,
                                       android.net.http.SslError error) {
            handler.cancel();
            String failedUrl = error == null ? null : error.getUrl();
            boolean mainFrameFailure = failedUrl != null
                    && (failedUrl.equals(pendingMainFrameUrl)
                    || failedUrl.equals(currentServerUrl + "/mobile"));
            if (mainFrameFailure) {
                pendingMainFrameUrl = null;
                handleMainFrameFailure();
            }
        }
    }

    private final class OfmWebChromeClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                         FileChooserParams params) {
            if (callback == null) {
                return false;
            }
            cancelFileChooser();
            filePathCallback = callback;
            pendingFileChooserParams = params;

            String permission = requiredMediaPermission();
            if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{permission}, REQUEST_FILE_PERMISSION);
            } else {
                launchFileChooser();
            }
            return true;
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            if (request == null) {
                return;
            }
            if (!isTrustedOrigin(request.getOrigin())) {
                request.deny();
                return;
            }

            String[] resources = request.getResources();
            if (resources == null || resources.length == 0) {
                request.deny();
                return;
            }
            for (String resource : resources) {
                if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                    request.deny();
                    return;
                }
            }

            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                return;
            }

            if (pendingPermissionRequest != null) {
                request.deny();
                return;
            }
            pendingPermissionRequest = request;
            requestPermissions(
                    new String[]{Manifest.permission.RECORD_AUDIO},
                    REQUEST_AUDIO_PERMISSION
            );
        }
    }

    public final class OfmHost {
        @JavascriptInterface
        public boolean saveServer(String url) {
            if (!showingSetup) {
                return false;
            }
            String normalized = normalizeServerUrl(url);
            if (normalized == null) {
                return false;
            }
            preferences.edit()
                    .putString(KEY_SERVER_URL, normalized)
                    .putString(KEY_LAST_URL, normalized)
                    .apply();
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    loadRemote(normalized);
                }
            });
            return true;
        }

        @JavascriptInterface
        public void resetServer() {
            if (!showingSetup) {
                return;
            }
            preferences.edit()
                    .remove(KEY_SERVER_URL)
                    .remove(KEY_LAST_URL)
                    .apply();
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    loadSetup(false);
                }
            });
        }

        @JavascriptInterface
        public boolean openExternal(String url) {
            if (!showingSetup || !isSafeHttpUrl(url)) {
                return false;
            }
            String safeUrl = url.trim();
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    openExternalInBrowser(safeUrl);
                }
            });
            return true;
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                String versionName = getPackageManager()
                        .getPackageInfo(getPackageName(), 0).versionName;
                return versionName == null ? "1.0.0" : versionName;
            } catch (PackageManager.NameNotFoundException exception) {
                return "1.0.0";
            }
        }
    }

    private boolean isNightMode() {
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    private void applySurfaceColors() {
        boolean night = isNightMode();
        int color = getColor(night ? R.color.surface_night : R.color.surface);
        View root = findViewById(R.id.root);
        root.setBackgroundColor(color);
        if (webView != null) {
            webView.setBackgroundColor(color);
        }
        applySystemBarTheme(night, color);
    }

    private void applySystemBarTheme(boolean night, int color) {
        Window window = getWindow();
        window.setStatusBarColor(color);
        window.setNavigationBarColor(color);
        int flags = window.getDecorView().getSystemUiVisibility();
        if (night) {
            flags &= ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        } else {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        window.getDecorView().setSystemUiVisibility(flags);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applySurfaceColors();
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            finish();
        }
    }

    @Override
    protected void onDestroy() {
        if (pendingPermissionRequest != null) {
            pendingPermissionRequest.deny();
            pendingPermissionRequest = null;
        }
        cancelFileChooser();
        if (webView != null) {
            webView.stopLoading();
            detachBridge();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
