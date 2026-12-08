package com.wecanfind.app

import android.net.Uri
import android.webkit.CookieManager
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.util.concurrent.TimeUnit

/**
 * CORS-free OkHttp bridge used by EngineWebView's fetch() shim.
 * Solves cross-origin blocking for Bilibili API/subtitles and YouTube watch/captions
 * while automatically syncing Android CookieManager cookies per hop (including HttpOnly
 * and intermediate 302 Set-Cookie headers, without ever leaking cookies across hosts!).
 */
object NativeHttpBridge {

    private const val MAX_BODY_BYTES = 4 * 1024 * 1024

    private val webViewCookieJar = object : CookieJar {
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            if (cookies.isEmpty()) return
            val cm = CookieManager.getInstance()
            val urlStr = url.toString()
            for (c in cookies) {
                runCatching { cm.setCookie(urlStr, c.toString()) }
            }
            runCatching { cm.flush() }
        }

        override fun loadForRequest(url: HttpUrl): List<Cookie> {
            val cm = CookieManager.getInstance()
            val host = url.host.lowercase()
            val merged = linkedMapOf<String, String>()
            val probeUrls = linkedSetOf(url.toString())
            when {
                hostMatches(host, "bilibili.com") -> probeUrls.add("https://www.bilibili.com/")
                hostMatches(host, "youtube.com") -> probeUrls.add("https://www.youtube.com/")
                hostMatches(host, "zhihu.com") -> probeUrls.add("https://www.zhihu.com/")
                hostMatches(host, "xiaohongshu.com") -> probeUrls.add("https://www.xiaohongshu.com/")
            }
            for (p in probeUrls) {
                val raw = runCatching { cm.getCookie(p) }.getOrNull() ?: continue
                for (pair in raw.split(";")) {
                    val t = pair.trim()
                    val eq = t.indexOf('=')
                    if (eq > 0) {
                        val k = t.substring(0, eq).trim()
                        val v = t.substring(eq + 1).trim()
                        if (k.isNotEmpty() && !merged.containsKey(k)) {
                            merged[k] = v
                        }
                    }
                }
            }
            val out = ArrayList<Cookie>(merged.size)
            for ((k, v) in merged) {
                runCatching {
                    Cookie.Builder()
                        .name(k)
                        .value(v)
                        .domain(host)
                        .path("/")
                        .build()
                }.getOrNull()?.let { out.add(it) }
            }
            return out
        }
    }

    private val clientWithCookies: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .cookieJar(webViewCookieJar)
        .build()

    private val clientNoCookies: OkHttpClient = clientWithCookies.newBuilder()
        .cookieJar(CookieJar.NO_COOKIES)
        .build()

    fun execute(payload: JSONObject): JSONObject {
        val url = payload.optString("url", "").trim()
        require(url.startsWith("http://") || url.startsWith("https://")) { "Invalid URL scheme" }

        val method = payload.optString("method", "GET").uppercase()
        val includeCreds = payload.optBoolean("includeCreds", true)
        val headersObj = payload.optJSONObject("headers")
        val bodyStr = if (payload.isNull("body")) null else payload.optString("body", "")

        val builder = Request.Builder().url(url)
        var hasUa = false
        var hasReferer = false
        var hasAccept = false
        var contentType = "application/json; charset=utf-8"

        if (headersObj != null) {
            val keys = headersObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val v = headersObj.optString(k, "")
                if (v.isNotEmpty()) {
                    when (k.lowercase()) {
                        "user-agent" -> hasUa = true
                        "referer" -> hasReferer = true
                        "accept" -> hasAccept = true
                        "content-type" -> contentType = v
                        "cookie" -> continue // managed safely per hop by CookieJar
                    }
                    runCatching { builder.header(k, v) }
                }
            }
        }

        if (!hasUa) builder.header("User-Agent", AppConfig.DESKTOP_UA)
        if (!hasAccept) builder.header("Accept", "application/json, text/plain, text/html, */*")
        builder.header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")

        val host = runCatching { Uri.parse(url).host?.lowercase() }.getOrNull() ?: ""
        if (!hasReferer) {
            when {
                hostMatches(host, "bilibili.com") -> {
                    builder.header("Referer", "https://www.bilibili.com/")
                    builder.header("Origin", "https://www.bilibili.com")
                }
                hostMatches(host, "youtube.com") -> {
                    builder.header("Referer", "https://www.youtube.com/")
                }
                hostMatches(host, "zhihu.com") -> {
                    builder.header("Referer", "https://www.zhihu.com/")
                }
                hostMatches(host, "xiaohongshu.com") -> {
                    builder.header("Referer", "https://www.xiaohongshu.com/")
                }
            }
        }

        val reqBody = when (method) {
            "POST", "PUT", "PATCH" -> (bodyStr ?: "").toRequestBody(contentType.toMediaTypeOrNull())
            "DELETE" -> bodyStr?.toRequestBody(contentType.toMediaTypeOrNull())
            else -> null
        }
        builder.method(method, reqBody)

        val httpClient = if (includeCreds) clientWithCookies else clientNoCookies
        httpClient.newCall(builder.build()).execute().use { resp ->
            val safeText = readBoundedBody(resp.body?.byteStream(), resp.body?.contentType()?.charset(Charsets.UTF_8))
            val respHeaders = JSONObject()
            for (name in resp.headers.names()) {
                if (!name.equals("Set-Cookie", ignoreCase = true)) {
                    respHeaders.put(name, resp.header(name) ?: "")
                }
            }
            return JSONObject().apply {
                put("status", resp.code)
                put("statusText", resp.message)
                put("url", resp.request.url.toString())
                put("headers", respHeaders)
                put("body", safeText)
            }
        }
    }

    private fun readBoundedBody(stream: java.io.InputStream?, charset: Charset?): String {
        if (stream == null) return ""
        val baos = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        stream.use { input ->
            while (total < MAX_BODY_BYTES) {
                val toRead = minOf(buf.size, MAX_BODY_BYTES - total)
                val n = input.read(buf, 0, toRead)
                if (n <= 0) break
                baos.write(buf, 0, n)
                total += n
            }
        }
        return String(baos.toByteArray(), charset ?: Charsets.UTF_8)
    }

    private fun hostMatches(host: String, root: String): Boolean {
        return host == root || host.endsWith(".$root")
    }
}
