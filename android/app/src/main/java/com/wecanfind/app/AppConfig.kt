package com.wecanfind.app

import android.content.Context
import android.net.Uri

object AppConfig {
    private const val PREFS_NAME = "wcf_app_prefs"
    private const val KEY_SERVER_URL = "server_url"

    // Standard desktop Chromium User-Agent (no "wv" marker to reduce anti-bot false positives)
    const val DESKTOP_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    // Clean mobile Chrome User-Agent (for SMS / mobile-web quick login toggle)
    const val MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    fun getServerUrl(context: Context): String {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_SERVER_URL, null)
            ?.trim()
            ?.trimEnd('/')
        if (!raw.isNullOrEmpty() && (raw.startsWith("https://") || raw.startsWith("http://"))) {
            return raw
        }
        return BuildConfig.DEFAULT_APP_URL.trimEnd('/')
    }

    fun setServerUrl(context: Context, url: String) {
        val cleaned = url.trim().trimEnd('/')
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SERVER_URL, cleaned)
            .apply()
    }

    fun isTrustedAppOrigin(context: Context, currentUrl: String?): Boolean {
        if (currentUrl.isNullOrBlank()) return false
        val target = runCatching { Uri.parse(currentUrl) }.getOrNull() ?: return false
        val scheme = target.scheme?.lowercase() ?: return false
        val host = target.host?.lowercase() ?: return false
        if (scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "10.0.2.2")) {
            return true
        }
        val configured = runCatching { Uri.parse(getServerUrl(context)) }.getOrNull() ?: return false
        return scheme == configured.scheme?.lowercase() &&
            host == configured.host?.lowercase() &&
            target.port == configured.port
    }

    fun isBlockedAppScheme(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val low = url.trim().lowercase()
        return !(low.startsWith("http://") ||
            low.startsWith("https://") ||
            low.startsWith("about:") ||
            low.startsWith("data:") ||
            low.startsWith("blob:") ||
            low.startsWith("javascript:"))
    }
}
