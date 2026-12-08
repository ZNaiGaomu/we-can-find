package com.wecanfind.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native Android host running companion-extension/background.js unmodified inside a headless
 * EngineWebView (via chrome_shim.js), backed by:
 * - NativeHttpBridge (CORS-free OkHttp with real CookieManager cookies incl. HttpOnly!)
 * - CookieHelper (full cookie read + precise per-domain expiry logout)
 * - HelperWebViewPool (hidden desktop-viewport 1280x900 WebViews underneath MainWebView,
 *   capped at 2 concurrent tabs to prevent OOM on mobile devices!)
 * - Nonce-verified async Promise executeScript callbacks (handles async extractors safely!)
 */
class CompanionHost(
    private val context: Context,
    private val helperContainer: FrameLayout,
    private val scope: CoroutineScope,
    private val onDispatchResult: (reqId: String, ok: Boolean, jsonOrError: String) -> Unit,
    private val onReady: (version: String) -> Unit
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val random = SecureRandom()
    private val tabIdSeq = AtomicInteger(200)

    private var engineWebView: WebView? = null
    @Volatile
    var isReady: Boolean = false
        private set
    @Volatile
    var manifestVersion: String = "2.1.3"
        private set

    private data class HelperTab(
        val id: Int,
        val webView: WebView,
        @Volatile var url: String = "about:blank",
        @Volatile var status: String = "loading"
    )

    private data class PendingExec(
        val tabId: Int,
        val engineReqId: String,
        val nonce: String,
        val timeoutRunnable: Runnable
    )

    private val tabs = ConcurrentHashMap<Int, HelperTab>()
    private val pendingExecs = ConcurrentHashMap<String, PendingExec>()
    private val queuedDispatches = mutableListOf<Triple<String, String, String>>()
    private val queuedTabCreates = mutableListOf<Pair<String, String>>()

    @SuppressLint("SetJavaScriptEnabled")
    fun start() {
        manifestVersion = readBundledManifestVersion()
        mainHandler.post {
            if (engineWebView != null) return@post
            val assetLoader = WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
                .build()

            val wv = WebView(context).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.allowFileAccess = false
                settings.cacheMode = WebSettings.LOAD_NO_CACHE
                settings.userAgentString = AppConfig.DESKTOP_UA
                addJavascriptInterface(EngineJsInterface(), "AndroidEngine")
                webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: WebResourceRequest
                    ): WebResourceResponse? {
                        return assetLoader.shouldInterceptRequest(request.url)
                    }
                }
            }
            helperContainer.addView(wv, FrameLayout.LayoutParams(1, 1))
            engineWebView = wv
            wv.loadUrl("https://appassets.androidplatform.net/assets/companion/engine.html")
        }
    }

    fun dispatch(reqId: String, action: String, payloadJson: String) {
        if (action == "PING") {
            val obj = JSONObject().apply {
                put("version", manifestVersion)
                put("runtime", "android_app")
                put("ok", true)
            }
            onDispatchResult(reqId, true, obj.toString())
            return
        }
        mainHandler.post {
            if (!isReady || engineWebView == null) {
                synchronized(queuedDispatches) {
                    queuedDispatches.add(Triple(reqId, action, payloadJson))
                }
                return@post
            }
            evalEngineDispatch(reqId, action, payloadJson)
        }
    }

    fun destroy() {
        val cleanup = {
            closeAllHelperTabs()
            mainHandler.removeCallbacksAndMessages(null)
            engineWebView?.let { wv ->
                runCatching {
                    wv.stopLoading()
                    (wv.parent as? ViewGroup)?.removeView(wv)
                    wv.destroy()
                }
            }
            engineWebView = null
            isReady = false
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            cleanup()
        } else {
            mainHandler.post(cleanup)
        }
    }

    private fun evalEngineDispatch(reqId: String, action: String, payloadJson: String) {
        val js = "window.__WCF_ENGINE_DISPATCH__(${JSONObject.quote(reqId)}, ${JSONObject.quote(action)}, ${JSONObject.quote(payloadJson)});"
        engineWebView?.evaluateJavascript(js, null)
    }

    private fun resolveEngineCall(id: String, ok: Boolean, jsonOrError: String) {
        mainHandler.post {
            // Always quote payload as a JS string literal (never raw code interpolation) to prevent third-party JS injection!
            val safePayload = if (ok) jsonOrError.ifBlank { "null" } else jsonOrError
            engineWebView?.evaluateJavascript(
                "window.__WCF_ENGINE_RESOLVE__(${JSONObject.quote(id)}, $ok, ${JSONObject.quote(safePayload)}, $ok);",
                null
            )
        }
    }

    private fun emitTabEvent(evt: String, tabId: Int, status: String, url: String) {
        mainHandler.post {
            val info = JSONObject().apply {
                put("status", status)
                put("url", url)
            }
            val tab = JSONObject().apply {
                put("id", tabId)
                put("windowId", 100)
                put("status", status)
                put("url", url)
            }
            engineWebView?.evaluateJavascript(
                "window.__WCF_ENGINE_TAB_EVENT__(${JSONObject.quote(evt)}, $tabId, $info, $tab);",
                null
            )
        }
    }

    private inner class EngineJsInterface {
        @JavascriptInterface
        fun getManifestVersion(): String = manifestVersion

        @JavascriptInterface
        fun onEngineReady(ver: String) {
            if (ver.isNotBlank()) manifestVersion = ver
            isReady = true
            onReady(manifestVersion)
            mainHandler.post {
                val pending = synchronized(queuedDispatches) {
                    val copy = queuedDispatches.toList()
                    queuedDispatches.clear()
                    copy
                }
                for ((rid, act, p) in pending) {
                    evalEngineDispatch(rid, act, p)
                }
            }
        }

        @JavascriptInterface
        fun onDispatchResult(reqId: String, ok: Boolean, jsonOrError: String) {
            onDispatchResult.invoke(reqId, ok, jsonOrError)
        }

        @JavascriptInterface
        fun call(id: String, method: String, payloadJson: String) {
            val payload = runCatching { JSONObject(payloadJson) }.getOrDefault(JSONObject())
            when (method) {
                "httpFetch" -> scope.launch(Dispatchers.IO) {
                    try {
                        val res = NativeHttpBridge.execute(payload)
                        resolveEngineCall(id, true, res.toString())
                    } catch (e: Exception) {
                        resolveEngineCall(id, false, e.message ?: "HTTP request failed")
                    }
                }
                "cookiesGetAll" -> scope.launch(Dispatchers.IO) {
                    try {
                        val arr = CookieHelper.getAll(payload)
                        resolveEngineCall(id, true, arr.toString())
                    } catch (e: Exception) {
                        resolveEngineCall(id, false, e.message ?: "cookiesGetAll failed")
                    }
                }
                "cookiesRemove" -> scope.launch(Dispatchers.IO) {
                    try {
                        val obj = CookieHelper.remove(payload)
                        resolveEngineCall(id, true, obj.toString())
                    } catch (e: Exception) {
                        resolveEngineCall(id, false, e.message ?: "cookiesRemove failed")
                    }
                }
                "tabCreate" -> mainHandler.post {
                    val url = payload.optString("url", "about:blank").ifBlank { "about:blank" }
                    if (tabs.size >= MAX_HELPER_TABS) {
                        queuedTabCreates.add(id to url)
                    } else {
                        createHelperTabNow(id, url)
                    }
                }
                "tabGet" -> {
                    val tabId = payload.optInt("tabId", -1)
                    val tab = tabs[tabId]
                    if (tab == null) {
                        resolveEngineCall(id, false, "No tab with id $tabId")
                    } else {
                        resolveEngineCall(id, true, JSONObject().apply {
                            put("id", tab.id)
                            put("windowId", 100)
                            put("url", tab.url)
                            put("status", tab.status)
                        }.toString())
                    }
                }
                "tabUpdate" -> mainHandler.post {
                    val tabId = payload.optInt("tabId", -1)
                    val url = payload.optString("url", "")
                    val tab = tabs[tabId]
                    if (tab == null) {
                        resolveEngineCall(id, false, "No tab with id $tabId")
                        return@post
                    }
                    if (url.isNotBlank() && !AppConfig.isBlockedAppScheme(url)) {
                        tab.url = url
                        tab.status = "loading"
                        tab.webView.loadUrl(url)
                    }
                    resolveEngineCall(id, true, JSONObject().apply {
                        put("id", tab.id)
                        put("windowId", 100)
                        put("url", tab.url)
                        put("status", tab.status)
                    }.toString())
                }
                "tabRemove" -> mainHandler.post {
                    val tabId = payload.optInt("tabId", -1)
                    removeHelperTab(tabId)
                    resolveEngineCall(id, true, "true")
                }
                "windowCloseAll" -> mainHandler.post {
                    closeAllHelperTabs()
                    resolveEngineCall(id, true, "true")
                }
                "executeScript" -> mainHandler.post {
                    val tabId = payload.optInt("tabId", -1)
                    val funcSrc = payload.optString("funcSrc", "() => null")
                    val argsArr = payload.optJSONArray("args") ?: JSONArray()
                    runAsyncScriptInTab(id, tabId, funcSrc, argsArr)
                }
                else -> resolveEngineCall(id, false, "Unknown engine method: $method")
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createHelperTabNow(engineReqId: String, initialUrl: String) {
        val tabId = tabIdSeq.incrementAndGet()
        lateinit var helperTab: HelperTab
        val wv = WebView(context).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.userAgentString = AppConfig.DESKTOP_UA
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.mediaPlaybackRequiresUserGesture = true
            // Skip image downloads inside headless helper tabs to save mobile bandwidth & memory
            settings.loadsImagesAutomatically = false
            settings.blockNetworkImage = true

            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)

            addJavascriptInterface(HelperCallbackInterface(), "__WCF_CB__")

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val target = request.url?.toString() ?: return false
                    // Block xhsdiscover://, bilibili://, zhihu://, intent:// native app redirects!
                    if (AppConfig.isBlockedAppScheme(target)) return true
                    return false
                }

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    val u = url ?: return
                    helperTab.url = u
                    helperTab.status = "loading"
                    emitTabEvent("updated", tabId, "loading", u)
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    val u = url ?: helperTab.url
                    helperTab.url = u
                    helperTab.status = "complete"
                    emitTabEvent("updated", tabId, "complete", u)
                }
            }
        }

        // Attach beneath MainWebView with real desktop viewport (1280x900) so scroll & lazy-load stay active!
        helperContainer.addView(wv, FrameLayout.LayoutParams(1280, 900))
        helperTab = HelperTab(
            id = tabId,
            webView = wv,
            url = initialUrl,
            status = if (initialUrl == "about:blank") "complete" else "loading"
        )
        tabs[tabId] = helperTab

        if (initialUrl != "about:blank" && !AppConfig.isBlockedAppScheme(initialUrl)) {
            wv.loadUrl(initialUrl)
        } else {
            wv.loadUrl("about:blank")
        }

        resolveEngineCall(engineReqId, true, JSONObject().apply {
            put("id", tabId)
            put("windowId", 100)
            put("url", helperTab.url)
            put("status", helperTab.status)
        }.toString())
    }

    private fun removeHelperTab(tabId: Int, dequeueNext: Boolean = true) {
        val tab = tabs.remove(tabId) ?: return
        val iter = pendingExecs.entries.iterator()
        while (iter.hasNext()) {
            val e = iter.next()
            if (e.value.tabId == tabId) {
                iter.remove()
                mainHandler.removeCallbacks(e.value.timeoutRunnable)
                resolveEngineCall(e.value.engineReqId, false, "辅助页面已关闭")
            }
        }
        runCatching {
            tab.webView.stopLoading()
            tab.webView.loadUrl("about:blank")
            (tab.webView.parent as? ViewGroup)?.removeView(tab.webView)
            tab.webView.destroy()
        }
        emitTabEvent("removed", tabId, "complete", tab.url)
        if (dequeueNext && queuedTabCreates.isNotEmpty() && tabs.size < MAX_HELPER_TABS) {
            val (nextReqId, nextUrl) = queuedTabCreates.removeAt(0)
            createHelperTabNow(nextReqId, nextUrl)
        }
    }

    private fun closeAllHelperTabs() {
        // Drain and reject queued tab creations FIRST so removing active tabs never spawns leaked WebViews!
        val queued = queuedTabCreates.toList()
        queuedTabCreates.clear()
        for ((qReqId, _) in queued) {
            resolveEngineCall(qReqId, false, "辅助窗口已关闭")
        }
        val ids = tabs.keys.toList()
        for (id in ids) removeHelperTab(id, dequeueNext = false)
        val execSnapshot = pendingExecs.entries.toList()
        pendingExecs.clear()
        for ((_, pe) in execSnapshot) {
            mainHandler.removeCallbacks(pe.timeoutRunnable)
            resolveEngineCall(pe.engineReqId, false, "辅助窗口已关闭")
        }
    }

    private fun runAsyncScriptInTab(engineReqId: String, tabId: Int, funcSrc: String, argsArr: JSONArray) {
        val tab = tabs[tabId]
        if (tab == null) {
            resolveEngineCall(engineReqId, false, "Helper tab $tabId not found")
            return
        }
        val callId = "sc_${System.nanoTime()}"
        val nonce = generateNonce()
        val timeoutRunnable = Runnable {
            val removed = pendingExecs.remove(callId)
            if (removed != null) {
                resolveEngineCall(removed.engineReqId, false, "页面脚本执行超时")
            }
        }
        pendingExecs[callId] = PendingExec(tabId, engineReqId, nonce, timeoutRunnable)
        mainHandler.postDelayed(timeoutRunnable, 45000)

        // Wrap func inside Promise.resolve(...) so async extractors await cleanly before calling back!
        val wrappedJs = """
            (function() {
              const __cid = ${JSONObject.quote(callId)};
              const __n = ${JSONObject.quote(nonce)};
              const __args = $argsArr;
              try {
                const __fn = ($funcSrc);
                Promise.resolve(__fn.apply(null, __args)).then(
                  function(val) {
                    let out = "null";
                    try { out = JSON.stringify(val === undefined ? null : val); } catch (e) { out = "null"; }
                    if (window.__WCF_CB__) window.__WCF_CB__.onScriptResult(__cid, __n, true, out);
                  },
                  function(err) {
                    const msg = String(err && err.message ? err.message : err);
                    if (window.__WCF_CB__) window.__WCF_CB__.onScriptResult(__cid, __n, false, msg);
                  }
                );
              } catch (err) {
                const msg = String(err && err.message ? err.message : err);
                if (window.__WCF_CB__) window.__WCF_CB__.onScriptResult(__cid, __n, false, msg);
              }
            })();
        """.trimIndent()
        tab.webView.evaluateJavascript(wrappedJs, null)
    }

    private inner class HelperCallbackInterface {
        @JavascriptInterface
        fun onScriptResult(callId: String, nonce: String, ok: Boolean, jsonOrError: String) {
            val entry = pendingExecs[callId] ?: return
            // Constant-scope nonce check prevents any untrusted third-party page script from spoofing results
            if (entry.nonce != nonce) return
            pendingExecs.remove(callId)
            mainHandler.removeCallbacks(entry.timeoutRunnable)
            resolveEngineCall(entry.engineReqId, ok, if (ok) jsonOrError.ifBlank { "null" } else jsonOrError)
        }
    }

    private fun generateNonce(): String {
        val bytes = ByteArray(16)
        random.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun readBundledManifestVersion(): String {
        return runCatching {
            context.assets.open("companion/manifest.json").use { input ->
                val obj = JSONObject(input.readBytes().toString(Charsets.UTF_8))
                obj.optString("version", "2.1.3").ifBlank { "2.1.3" }
            }
        }.getOrDefault("2.1.3")
    }

    companion object {
        private const val MAX_HELPER_TABS = 2
    }
}
