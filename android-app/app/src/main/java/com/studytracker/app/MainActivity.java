package com.studytracker.app;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.accounts.AccountManagerCallback;
import android.accounts.AccountManagerFuture;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Strictly domain-locked Android app for Study Tracker.
 * - Uses native Android AccountManager picker so clicking "Continue with Google"
 *   connects directly to a Gmail account already signed into the phone (no password!).
 * - Only Study Tracker (Firebase), required Google APIs, and Google study tools
 *   (Docs / Drive / Tasks / Calendar) are allowed. Every other website is blocked
 *   at both navigation and network-request level.
 */
public class MainActivity extends Activity {

    private static final String HOME_URL = "https://study-tracker-e89f2.web.app";

    private static final int REQ_PICK_ACCOUNT = 1001;
    // Basic identity scopes for instant 1-tap Firebase Sign-In (avoids Family Link parent prompt!).
    private static final String GOOGLE_SIGNIN_SCOPES = "oauth2:openid email profile";
    // Extended scopes requested ONLY when the user explicitly taps "Connect Google" for Tasks/Calendar sync.
    private static final String GOOGLE_SYNC_SCOPES =
            "oauth2:openid email profile "
                    + "https://www.googleapis.com/auth/tasks "
                    + "https://www.googleapis.com/auth/calendar "
                    + "https://www.googleapis.com/auth/drive.metadata.readonly";

    private static final Set<String> ALLOWED_NAV_HOSTS = new HashSet<>(Arrays.asList(
            "study-tracker-e89f2.web.app",
            "study-tracker-e89f2.firebaseapp.com",
            "docs.google.com",
            "drive.google.com",
            "calendar.google.com",
            "tasks.google.com",
            "accounts.google.com"
    ));

    private static final Set<String> ALLOWED_RESOURCE_HOSTS = new HashSet<>(Arrays.asList(
            "firestore.googleapis.com",
            "identitytoolkit.googleapis.com",
            "securetoken.googleapis.com",
            "firebaseinstallations.googleapis.com",
            "content-firebaseappcheck.googleapis.com",
            "oauth2.googleapis.com",
            "apis.google.com",
            "www.googleapis.com",
            "tasks.googleapis.com",
            "content.googleapis.com",
            "www.gstatic.com",
            "ssl.gstatic.com",
            "fonts.googleapis.com",
            "fonts.gstatic.com",
            "lh3.googleusercontent.com",
            "script.google.com",
            "script.googleusercontent.com"
    ));

    private WebView webView;
    private ProgressBar progressBar;
    private long lastBlockToastMs = 0L;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        getWindow().setStatusBarColor(Color.parseColor("#090e1a"));
        getWindow().setNavigationBarColor(Color.parseColor("#090e1a"));

        progressBar = findViewById(R.id.progress_bar);
        webView = findViewById(R.id.webview);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setGeolocationEnabled(false);
        settings.setSavePassword(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        WebView.setWebContentsDebuggingEnabled(false);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        // Expose native phone Google account picker to Study Tracker web app
        webView.addJavascriptInterface(new AndroidBridge(), "StudyTrackerAndroid");

        webView.setWebViewClient(new LockedWebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView tempView = new WebView(MainActivity.this);
                tempView.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        Uri uri = request.getUrl();
                        if (isAllowedNavUri(uri)) {
                            webView.loadUrl(uri.toString());
                        } else {
                            notifyBlocked(uri);
                        }
                        v.destroy();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(tempView);
                resultMsg.sendToTarget();
                return true;
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            // Clear only HTTP resource cache (keeps Firebase/Google login cookies & localStorage intact!)
            // so newly deployed web updates always load immediately on app launch.
            webView.clearCache(true);
            webView.loadUrl(HOME_URL);
        }
    }

    private boolean isHomeOrigin() {
        String currentUrl = webView != null ? webView.getUrl() : null;
        if (currentUrl == null) return false;
        Uri uri = Uri.parse(currentUrl);
        return "https".equals(safeLower(uri.getScheme()))
                && "study-tracker-e89f2.web.app".equals(safeLower(uri.getHost()));
    }

    /**
     * Native JS bridge for zero-password Google Sign-In using phone accounts.
     * Strictly restricted to https://study-tracker-e89f2.web.app origin only.
     */
    private class AndroidBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return true;
        }

        @JavascriptInterface
        public void signInWithPhoneGoogle() {
            runOnUiThread(() -> {
                if (!isHomeOrigin()) return;
                launchPhoneAccountPicker();
            });
        }

        @JavascriptInterface
        public void requestSyncScopes(String email) {
            runOnUiThread(() -> {
                if (!isHomeOrigin()) return;
                if (email == null || email.trim().isEmpty()) {
                    launchPhoneAccountPicker();
                    return;
                }
                fetchTokenForAccount(new Account(email.trim(), "com.google"), GOOGLE_SYNC_SCOPES, false, true);
            });
        }

        @JavascriptInterface
        public void refreshTokenSilently(String email) {
            if (email == null || email.trim().isEmpty()) return;
            runOnUiThread(() -> {
                if (!isHomeOrigin()) return;
                fetchTokenForAccount(new Account(email.trim(), "com.google"), GOOGLE_SYNC_SCOPES, true, true);
            });
        }

        @JavascriptInterface
        public void invalidateToken(String token) {
            if (token == null || token.isEmpty()) return;
            runOnUiThread(() -> {
                if (!isHomeOrigin()) return;
                try {
                    AccountManager.get(MainActivity.this).invalidateAuthToken("com.google", token);
                } catch (Exception ignored) {
                }
            });
        }
    }

    private void launchPhoneAccountPicker() {
        try {
            Intent intent = AccountManager.newChooseAccountIntent(
                    null,
                    null,
                    new String[]{"com.google"},
                    null,
                    null,
                    null,
                    null
            );
            startActivityForResult(intent, REQ_PICK_ACCOUNT);
        } catch (Exception e) {
            deliverNativeError("Could not open phone Google accounts: " + e.getMessage());
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_ACCOUNT) {
            if (resultCode == Activity.RESULT_OK && data != null) {
                String accountName = data.getStringExtra(AccountManager.KEY_ACCOUNT_NAME);
                String accountType = data.getStringExtra(AccountManager.KEY_ACCOUNT_TYPE);
                if (accountName != null && !accountName.isEmpty()) {
                    String type = (accountType != null && !accountType.isEmpty()) ? accountType : "com.google";
                    fetchTokenForAccount(new Account(accountName, type), GOOGLE_SIGNIN_SCOPES, false, false);
                } else {
                    deliverNativeError("No Gmail account selected.");
                }
            } else {
                deliverNativeError("Account selection cancelled.");
            }
        }
    }

    private void fetchTokenForAccount(Account account, String scopes, boolean silent, boolean hasSyncScopes) {
        AccountManager am = AccountManager.get(this);
        AccountManagerCallback<Bundle> callback = new AccountManagerCallback<Bundle>() {
            @Override
            public void run(AccountManagerFuture<Bundle> future) {
                try {
                    Bundle result = future.getResult();
                    if (result != null && result.containsKey(AccountManager.KEY_AUTHTOKEN)) {
                        String token = result.getString(AccountManager.KEY_AUTHTOKEN);
                        if (token != null && !token.isEmpty()) {
                            deliverNativeAuth(token, account.name, hasSyncScopes);
                            return;
                        }
                    }
                    if (!silent) {
                        deliverNativeError("Could not get Google token. Please try again.");
                    }
                } catch (Exception e) {
                    if (!silent) {
                        String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                        deliverNativeError("Google auth failed: " + msg);
                    }
                }
            }
        };

        if (silent) {
            am.getAuthToken(account, scopes, null, false, callback, null);
        } else {
            am.getAuthToken(account, scopes, null, this, callback, null);
        }
    }

    private void deliverNativeAuth(String token, String email, boolean hasSyncScopes) {
        String js = "if (window.__onNativeGoogleAuth) window.__onNativeGoogleAuth("
                + JSONObject.quote(token) + ","
                + JSONObject.quote(email) + ","
                + (hasSyncScopes ? "true" : "false") + ");";
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
        });
    }

    private void deliverNativeError(String message) {
        String js = "if (window.__onNativeGoogleError) window.__onNativeGoogleError("
                + JSONObject.quote(message) + ");";
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
        });
    }

    private boolean isAllowedNavUri(Uri uri) {
        if (uri == null) return false;
        String scheme = safeLower(uri.getScheme());
        if ("about".equals(scheme) || "blob".equals(scheme) || "data".equals(scheme)) {
            return true;
        }
        if (!"https".equals(scheme)) {
            return false;
        }
        String host = safeLower(uri.getHost());
        return ALLOWED_NAV_HOSTS.contains(host);
    }

    private boolean isAllowedResourceUri(Uri uri) {
        if (uri == null) return false;
        String scheme = safeLower(uri.getScheme());
        if ("about".equals(scheme) || "blob".equals(scheme) || "data".equals(scheme)) {
            return true;
        }
        if (!"https".equals(scheme)) {
            return false;
        }
        String host = safeLower(uri.getHost());
        if (ALLOWED_NAV_HOSTS.contains(host) || ALLOWED_RESOURCE_HOSTS.contains(host)) {
            return true;
        }
        return host.endsWith(".gstatic.com")
                || host.endsWith(".googleusercontent.com")
                || host.endsWith(".googleapis.com");
    }

    private String safeLower(String s) {
        return s == null ? "" : s.toLowerCase(Locale.US);
    }

    private void notifyBlocked(Uri uri) {
        long now = System.currentTimeMillis();
        if (now - lastBlockToastMs < 1800) return;
        lastBlockToastMs = now;
        String host = uri != null && uri.getHost() != null ? uri.getHost() : "this site";
        runOnUiThread(() ->
                Toast.makeText(
                        MainActivity.this,
                        "Blocked: " + host + " (only Study Tracker & Google study sites allowed)",
                        Toast.LENGTH_SHORT
                ).show()
        );
    }

    private class LockedWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isAllowedNavUri(uri)) {
                return false;
            }
            notifyBlocked(uri);
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isAllowedResourceUri(uri)) {
                return null;
            }
            if (request.isForMainFrame()) {
                notifyBlocked(uri);
            }
            byte[] empty = "Blocked by Study Tracker".getBytes(StandardCharsets.UTF_8);
            return new WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Blocked",
                    null,
                    new ByteArrayInputStream(empty)
            );
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            Uri uri = Uri.parse(url);
            if (!isAllowedNavUri(uri)) {
                view.stopLoading();
                notifyBlocked(uri);
                return;
            }
            super.onPageStarted(view, url, favicon);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript("if (window.__onNativeResume) window.__onNativeResume();", null);
        }
    }

    @Override
    protected void onPause() {
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
