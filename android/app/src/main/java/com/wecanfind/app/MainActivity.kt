package com.wecanfind.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.MediaStore
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

class MainActivity : AppCompatActivity() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private lateinit var rootFrame: FrameLayout
    private lateinit var helperContainer: FrameLayout
    private lateinit var mainWebView: WebView
    private lateinit var offlineOverlay: LinearLayout
    private lateinit var offlineMsg: TextView

    private lateinit var vaultBridge: VaultBridge
    private lateinit var companionHost: CompanionHost
    private lateinit var biometricVaultKey: BiometricVaultKey

    @Volatile
    private var currentMainUrl: String = ""
    @Volatile
    private var isDestroyedFlag: Boolean = false
    private var mainFrameLoadFailed: Boolean = false
    private var pendingClearHistory: Boolean = false
    private var lastHardReloadMs: Long = 0L
    private var pendingVaultPickReqId: String? = null
    private var pendingVaultPickUser: String? = null
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraPhotoUri: Uri? = null
    private var pendingSharedText: String? = null
    private var lastBackPressMs: Long = 0L

    private val safPickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val reqId = pendingVaultPickReqId
        val user = pendingVaultPickUser
        pendingVaultPickReqId = null
        pendingVaultPickUser = null
        if (reqId == null || user == null) return@registerForActivityResult

        val uri = result.data?.data
        if (result.resultCode == Activity.RESULT_OK && uri != null) {
            val saved = vaultBridge.savePickedTree(user, uri)
            val err = saved.optString("error", "")
            if (!saved.optBoolean("bound", false) && err.isNotEmpty()) {
                resolveVaultJs(reqId, false, err)
            } else {
                resolveVaultJs(reqId, true, saved.toString())
            }
        } else {
            resolveVaultJs(reqId, true, JSONObject().put("bound", false).toString())
        }
    }

    private val loginSheetLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val pKey = result.data?.getStringExtra(LoginWebViewActivity.EXTRA_PLATFORM).orEmpty()
            safeEvalMainJs(
                "window.__WCF_ANDROID_LOGIN_DONE__ && window.__WCF_ANDROID_LOGIN_DONE__(${JSONObject.quote(pKey)});"
            )
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingFileCallback
        pendingFileCallback = null
        val camUri = pendingCameraPhotoUri
        pendingCameraPhotoUri = null
        if (cb == null) return@registerForActivityResult

        if (result.resultCode != Activity.RESULT_OK) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = mutableListOf<Uri>()
        val clip = data?.clipData
        val singleData = data?.data
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { uris.add(it) }
            }
        } else if (singleData != null) {
            uris.add(singleData)
        } else if (camUri != null) {
            uris.add(camUri)
        }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* optional notification permission for foreground keep-alive */ }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        vaultBridge = VaultBridge(this)
        biometricVaultKey = BiometricVaultKey(this)

        // Root layout: hidden desktop-viewport helperContainer sits strictly UNDER mainWebView
        rootFrame = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#F4F7FB"))
        }

        helperContainer = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            // Keep alpha tiny and non-interactive behind opaque mainWebView so Chromium does not freeze scroll/timers
            isClickable = false
            isFocusable = false
        }

        mainWebView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = true
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            // Strip "; wv" token for full standard browser compatibility
            settings.userAgentString = settings.userAgentString.replace("; wv", "")

            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)

            addJavascriptInterface(AndroidVaultJs(), "AndroidVault")
            addJavascriptInterface(AndroidCompanionJs(), "AndroidCompanion")
            addJavascriptInterface(AndroidFilesJs(), "AndroidFiles")
            addJavascriptInterface(AndroidBiometricJs(), "AndroidBiometric")

            setDownloadListener { url, _, contentDisposition, mimeType, _ ->
                val safeMime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
                val guessedName = runCatching {
                    URLUtil.guessFileName(url, contentDisposition, safeMime)
                }.getOrNull()?.takeIf { it.isNotBlank() && it != "downloadfile.bin" } ?: run {
                    val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(safeMime.substringBefore(';')) ?: "bin"
                    "we-can-find-export.$ext"
                }
                if (url.startsWith("blob:")) {
                    val js = """
                        fetch(${JSONObject.quote(url)}).then(r => r.arrayBuffer()).then(buf => {
                          const u8 = new Uint8Array(buf);
                          let bin = "";
                          for (let i = 0; i < u8.length; i += 32768) {
                            bin += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
                          }
                          window.AndroidFiles && window.AndroidFiles.saveBase64File(${JSONObject.quote(guessedName)}, ${JSONObject.quote(safeMime)}, btoa(bin), true);
                        }).catch(() => {});
                    """.trimIndent()
                    evaluateJavascript(js, null)
                } else if (url.startsWith("http://") || url.startsWith("https://")) {
                    openExternalCustomTab(url)
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>,
                    fileChooserParams: FileChooserParams
                ): Boolean {
                    pendingFileCallback?.onReceiveValue(null)
                    pendingFileCallback = filePathCallback

                    val rawAccepts = fileChooserParams.acceptTypes
                        ?.flatMap { it.split(',') }
                        ?.map { it.trim() }
                        ?.filter { it.isNotBlank() }
                        .orEmpty()
                    val isZipOnly = rawAccepts.isNotEmpty() && rawAccepts.all {
                        it.equals(".zip", ignoreCase = true) || it.contains("zip", ignoreCase = true)
                    }
                    val allowMultiple = fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE

                    val contentIntent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        if (isZipOnly) {
                            putExtra(
                                Intent.EXTRA_MIME_TYPES,
                                arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream")
                            )
                        } else if (rawAccepts.isNotEmpty()) {
                            // Convert ".ext" entries via MimeTypeMap; if any extension (e.g. ".md") lacks a reliable MIME,
                            // keep "*/*" so Android's picker never grays out valid local files!
                            val resolvedMimes = linkedSetOf<String>()
                            var allResolvable = true
                            for (a in rawAccepts) {
                                if (a.contains('/')) {
                                    resolvedMimes.add(a)
                                } else if (a.startsWith(".")) {
                                    val ext = a.removePrefix(".").lowercase()
                                    if (ext == "md" || ext == "markdown" || ext == "log") {
                                        allResolvable = false
                                        break
                                    }
                                    val m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                                    if (m != null) resolvedMimes.add(m) else {
                                        allResolvable = false
                                        break
                                    }
                                } else {
                                    allResolvable = false
                                    break
                                }
                            }
                            if (allResolvable && resolvedMimes.isNotEmpty()) {
                                if (resolvedMimes.size == 1) {
                                    type = resolvedMimes.first()
                                } else {
                                    putExtra(Intent.EXTRA_MIME_TYPES, resolvedMimes.toTypedArray())
                                }
                            }
                        }
                        if (allowMultiple) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }

                    val extraIntents = mutableListOf<Intent>()
                    if (!isZipOnly) {
                        runCatching {
                            val camDir = File(cacheDir, "camera").apply { mkdirs() }
                            camDir.listFiles()?.sortedByDescending { it.lastModified() }?.drop(5)?.forEach { it.delete() }
                            val photo = File(camDir, "capture_${System.currentTimeMillis()}.jpg")
                            val uri = FileProvider.getUriForFile(
                                this@MainActivity,
                                "${packageName}.fileprovider",
                                photo
                            )
                            pendingCameraPhotoUri = uri
                            extraIntents.add(Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                            })
                        }
                    }

                    val chooser = Intent.createChooser(
                        contentIntent,
                        if (isZipOnly) "选择存档包 (.zip)" else "选择图片 / PDF / 文件或拍照"
                    ).apply {
                        if (extraIntents.isNotEmpty()) {
                            putExtra(Intent.EXTRA_INITIAL_INTENTS, extraIntents.toTypedArray())
                        }
                    }
                    val launched = runCatching { fileChooserLauncher.launch(chooser) }.isSuccess
                    if (!launched) {
                        pendingFileCallback = null
                        pendingCameraPhotoUri = null
                        filePathCallback.onReceiveValue(null)
                        Toast.makeText(this@MainActivity, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show()
                        return false
                    }
                    return true
                }

                override fun onCreateWindow(
                    view: WebView,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {
                    val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                    val tempWv = WebView(this@MainActivity)
                    val cleanupHandler = Handler(Looper.getMainLooper())
                    var destroyed = false
                    val destroyTemp = Runnable {
                        if (!destroyed) {
                            destroyed = true
                            runCatching { tempWv.stopLoading(); tempWv.destroy() }
                        }
                    }
                    cleanupHandler.postDelayed(destroyTemp, 10_000)
                    tempWv.webViewClient = object : WebViewClient() {
                        private fun handleTarget(target: String?) {
                            if (target.isNullOrBlank() || target == "about:blank") return
                            if (target.startsWith("http://") || target.startsWith("https://")) {
                                openExternalCustomTab(target)
                            }
                            cleanupHandler.removeCallbacks(destroyTemp)
                            destroyTemp.run()
                        }

                        override fun shouldOverrideUrlLoading(v: WebView, req: WebResourceRequest): Boolean {
                            handleTarget(req.url?.toString())
                            return true
                        }

                        override fun onPageStarted(v: WebView, url: String?, favicon: Bitmap?) {
                            // Fallback for WebView versions where window.open(..., "noopener") bypasses shouldOverrideUrlLoading
                            handleTarget(url)
                        }
                    }
                    transport.webView = tempWv
                    resultMsg.sendToTarget()
                    return true
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val u = request.url?.toString() ?: return false
                    if (AppConfig.isBlockedAppScheme(u)) return true
                    if (AppConfig.isTrustedAppOrigin(this@MainActivity, u)) {
                        return false
                    }
                    openExternalCustomTab(u)
                    return true
                }

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    mainFrameLoadFailed = false
                    if (!url.isNullOrBlank()) currentMainUrl = url
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    if (mainFrameLoadFailed) {
                        // Keep offlineOverlay visible instead of exposing Chromium's raw error page
                        offlineOverlay.visibility = View.VISIBLE
                        return
                    }
                    currentMainUrl = url.orEmpty()
                    offlineOverlay.visibility = View.GONE
                    if (pendingClearHistory && AppConfig.isTrustedAppOrigin(this@MainActivity, currentMainUrl)) {
                        pendingClearHistory = false
                        runCatching { view.clearHistory() }
                    }
                    // Push companion READY notification into MainWebView
                    if (companionHost.isReady && AppConfig.isTrustedAppOrigin(this@MainActivity, currentMainUrl)) {
                        notifyMainCompanionReady(companionHost.manifestVersion)
                    }
                    flushPendingShareText()
                }

                override fun onReceivedError(
                    view: WebView,
                    request: WebResourceRequest,
                    error: WebResourceError
                ) {
                    if (request.isForMainFrame) {
                        mainFrameLoadFailed = true
                        offlineMsg.text = "无法连接到 ${AppConfig.getServerUrl(this@MainActivity)}\n(${error.description})"
                        offlineOverlay.visibility = View.VISIBLE
                    }
                }
            }
        }

        offlineOverlay = buildOfflineOverlay()

        rootFrame.addView(helperContainer)
        rootFrame.addView(mainWebView)
        rootFrame.addView(offlineOverlay)
        setContentView(rootFrame)

        ViewCompat.setOnApplyWindowInsetsListener(rootFrame) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        // Start embedded companion engine (runs companion-extension/background.js natively!)
        companionHost = CompanionHost(
            context = this,
            helperContainer = helperContainer,
            scope = scope,
            onDispatchResult = { reqId, ok, jsonOrError ->
                runOnUiThread {
                    val safePayload = if (ok) jsonOrError.ifBlank { "null" } else jsonOrError
                    safeEvalMainJs(
                        "window.__WCF_COMPANION_RESOLVE__ && window.__WCF_COMPANION_RESOLVE__(${JSONObject.quote(reqId)}, $ok, ${JSONObject.quote(safePayload)}, $ok);"
                    )
                }
            },
            onReady = { ver ->
                runOnUiThread {
                    if (AppConfig.isTrustedAppOrigin(this, currentMainUrl)) {
                        notifyMainCompanionReady(ver)
                    }
                }
            }
        )
        companionHost.start()

        setupBackHandler()
        captureIncomingShare(intent)

        loadAppUrl(clearHttpCache = false, cacheBust = false)
    }

    private fun buildFreshAppUrl(baseUrl: String, cacheBust: Boolean): String {
        if (!cacheBust) return baseUrl
        return runCatching {
            Uri.parse(baseUrl).buildUpon()
                .appendQueryParameter("_r", System.currentTimeMillis().toString())
                .build()
                .toString()
        }.getOrElse {
            val sep = if (baseUrl.contains("?")) "&" else "?"
            "$baseUrl${sep}_r=${System.currentTimeMillis()}"
        }
    }

    private fun loadAppUrl(clearHttpCache: Boolean = false, cacheBust: Boolean = false) {
        if (isDestroyedFlag || isFinishing || isDestroyed) return
        val baseUrl = AppConfig.getServerUrl(this)
        val targetUrl = buildFreshAppUrl(baseUrl, cacheBust)
        offlineOverlay.visibility = View.GONE
        mainFrameLoadFailed = false
        currentMainUrl = targetUrl
        if (clearHttpCache) {
            runCatching {
                mainWebView.stopLoading()
                // Clear HTTP resource cache ONLY; cookies, localStorage, IndexedDB, and SAF vault permissions stay intact
                mainWebView.clearCache(true)
            }
        }
        if (cacheBust) {
            pendingClearHistory = true
        }
        val headers = mapOf(
            "Cache-Control" to "no-cache",
            "Pragma" to "no-cache"
        )
        mainWebView.loadUrl(targetUrl, headers)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        captureIncomingShare(intent)
        flushPendingShareText()
    }

    override fun onResume() {
        super.onResume()
        if (AppConfig.isTrustedAppOrigin(this, currentMainUrl)) {
            safeEvalMainJs("window.__WCF_ON_RESUME__ && window.__WCF_ON_RESUME__();")
        }
    }

    override fun onDestroy() {
        isDestroyedFlag = true
        KeepAliveService.setActive(this, false)
        companionHost.destroy()
        runCatching {
            mainWebView.stopLoading()
            (mainWebView.parent as? ViewGroup)?.removeView(mainWebView)
            mainWebView.destroy()
        }
        scope.cancel()
        super.onDestroy()
    }

    private fun safeEvalMainJs(js: String, callback: ValueCallback<String>? = null) {
        if (isDestroyedFlag || isFinishing || isDestroyed) return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runCatching { mainWebView.evaluateJavascript(js, callback) }
        } else {
            runOnUiThread {
                if (!isDestroyedFlag && !isFinishing && !isDestroyed) {
                    runCatching { mainWebView.evaluateJavascript(js, callback) }
                }
            }
        }
    }

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (offlineOverlay.visibility == View.VISIBLE) {
                    finish()
                    return
                }
                mainWebView.evaluateJavascript(
                    "(window.__WCF_HANDLE_BACK__ ? Boolean(window.__WCF_HANDLE_BACK__()) : false)"
                ) { res ->
                    if (res == "true") return@evaluateJavascript
                    if (mainWebView.canGoBack()) {
                        mainWebView.goBack()
                    } else {
                        val now = System.currentTimeMillis()
                        if (now - lastBackPressMs < 1800) {
                            finish()
                        } else {
                            lastBackPressMs = now
                            Toast.makeText(this@MainActivity, "再按一次返回键退出 we-can-find", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        })
    }

    private fun captureIncomingShare(intent: Intent?) {
        if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val shared = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
            if (!shared.isNullOrEmpty()) {
                pendingSharedText = shared
            }
        }
    }

    private fun flushPendingShareText() {
        val text = pendingSharedText ?: return
        if (!AppConfig.isTrustedAppOrigin(this, currentMainUrl)) return
        pendingSharedText = null
        val obj = JSONObject().put("text", text)
        safeEvalMainJs("window.__WCF_RECEIVE_SHARE__ && window.__WCF_RECEIVE_SHARE__($obj);")
    }

    private fun notifyMainCompanionReady(version: String) {
        val detail = JSONObject().apply {
            put("version", version)
            put("runtime", "android_app")
        }
        safeEvalMainJs("window.__WCF_COMPANION_EVENT__ && window.__WCF_COMPANION_EVENT__('READY', $detail);")
    }

    private fun resolveVaultJs(reqId: String, ok: Boolean, jsonOrErr: String) {
        val safePayload = if (ok) jsonOrErr.ifBlank { "null" } else jsonOrErr
        safeEvalMainJs(
            "window.__WCF_VAULT_RESOLVE__ && window.__WCF_VAULT_RESOLVE__(${JSONObject.quote(reqId)}, $ok, ${JSONObject.quote(safePayload)}, $ok);"
        )
    }

    private fun resolveBioJs(reqId: String, ok: Boolean, valOrErr: String) {
        safeEvalMainJs(
            "window.__WCF_BIO_RESOLVE__ && window.__WCF_BIO_RESOLVE__(${JSONObject.quote(reqId)}, $ok, ${JSONObject.quote(valOrErr)});"
        )
    }

    private fun ensureTrustedOrigin(): Boolean = AppConfig.isTrustedAppOrigin(this, currentMainUrl)

    private fun openExternalCustomTab(url: String) {
        runCatching {
            val uri = Uri.parse(url)
            CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, uri)
        }.onFailure {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        }
    }

    private fun showServerUrlDialog() {
        val input = EditText(this).apply {
            setText(AppConfig.getServerUrl(this@MainActivity))
            hint = "https://we-can-find.gaomuxipian.com"
            setSingleLine(true)
        }
        AlertDialog.Builder(this)
            .setTitle("配置服务器地址（支持自托管）")
            .setMessage("默认连接官方在线版，也可填入你自己部署的 HTTPS 服务器（如 Cloudflare Workers）或本机调试地址（http://127.0.0.1）。")
            .setView(input)
            .setPositiveButton("保存并重新加载") { _, _ ->
                val v = input.text.toString().trim()
                if (v.startsWith("https://") || v.startsWith("http://")) {
                    AppConfig.setServerUrl(this, v)
                    loadAppUrl(clearHttpCache = true, cacheBust = false)
                } else {
                    Toast.makeText(this, "请输入以 https:// 或 http:// 开头的完整网址", Toast.LENGTH_SHORT).show()
                }
            }
            .setNeutralButton("恢复默认") { _, _ ->
                AppConfig.setServerUrl(this, BuildConfig.DEFAULT_APP_URL)
                loadAppUrl(clearHttpCache = true, cacheBust = false)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun buildOfflineOverlay(): LinearLayout {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#F4F7FB"))
            setPadding(dp(28), dp(28), dp(28), dp(28))
            visibility = View.GONE
        }
        val title = TextView(this).apply {
            text = "we-can-find · 暂时无法连接网络"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.parseColor("#132238"))
            gravity = Gravity.CENTER
        }
        offlineMsg = TextView(this).apply {
            text = "请检查网络连接后重试；您已绑定的手机本地文件夹中的 Markdown 笔记与报告可随时用任意本地编辑器离线查阅。"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setTextColor(Color.parseColor("#475569"))
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(22))
        }
        val retryBtn = TextView(this).apply {
            text = "重新连接"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.WHITE)
            setPadding(dp(26), dp(11), dp(26), dp(11))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor("#0D9488"))
            }
            setOnClickListener {
                loadAppUrl(clearHttpCache = true, cacheBust = true)
            }
        }
        val cfgBtn = TextView(this).apply {
            text = "切换自托管服务器地址"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setTextColor(Color.parseColor("#2563EB"))
            setPadding(dp(16), dp(14), dp(16), dp(8))
            setOnClickListener { showServerUrlDialog() }
        }
        box.addView(title)
        box.addView(offlineMsg)
        box.addView(retryBtn)
        box.addView(cfgBtn)
        return box
    }

    // ==================== JS BRIDGES (STRICT ORIGIN GUARDED) ====================

    private inner class AndroidVaultJs {
        @JavascriptInterface
        fun call(reqId: String, method: String, payloadJson: String) {
            if (!ensureTrustedOrigin()) {
                resolveVaultJs(reqId, false, "未授权来源调用本地文件夹")
                return
            }
            val payload = runCatching { JSONObject(payloadJson) }.getOrDefault(JSONObject())
            val username = payload.optString("username", "")

            when (method) {
                "getStatus" -> resolveVaultJs(reqId, true, vaultBridge.getStatus(username).toString())
                "unbindFolder" -> {
                    vaultBridge.unbindFolder(username)
                    resolveVaultJs(reqId, true, "true")
                }
                "pickFolder" -> runOnUiThread {
                    pendingVaultPickReqId?.let { prevId ->
                        resolveVaultJs(prevId, true, JSONObject().put("bound", false).toString())
                    }
                    pendingVaultPickReqId = reqId
                    pendingVaultPickUser = username
                    val i = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                        addFlags(
                            Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
                        )
                    }
                    val launched = runCatching { safPickerLauncher.launch(i) }.isSuccess
                    if (!launched) {
                        pendingVaultPickReqId = null
                        pendingVaultPickUser = null
                        resolveVaultJs(reqId, false, "无法打开系统文件夹选择器，请检查设备文件管理组件")
                    }
                }
                "readText" -> scope.launch {
                    try {
                        val txt = vaultBridge.readText(username, payload.optString("path", ""))
                        resolveVaultJs(reqId, true, if (txt == null) "null" else JSONObject.quote(txt))
                    } catch (e: Exception) {
                        resolveVaultJs(reqId, false, e.message ?: "读取失败")
                    }
                }
                "writeText" -> scope.launch {
                    try {
                        vaultBridge.writeText(username, payload.optString("path", ""), payload.optString("text", ""))
                        resolveVaultJs(reqId, true, "true")
                    } catch (e: Exception) {
                        resolveVaultJs(reqId, false, e.message ?: "写入失败")
                    }
                }
                "listFiles" -> scope.launch {
                    try {
                        val arr = vaultBridge.listFiles(username, payload.optString("subDir", ""))
                        resolveVaultJs(reqId, true, arr.toString())
                    } catch (e: Exception) {
                        resolveVaultJs(reqId, false, e.message ?: "列目录失败")
                    }
                }
                "getFingerprints" -> scope.launch {
                    try {
                        val arr = payload.optJSONArray("paths")
                        val paths = mutableListOf<String>()
                        if (arr != null) {
                            for (i in 0 until arr.length()) paths.add(arr.optString(i, ""))
                        }
                        val fp = vaultBridge.getFingerprints(username, paths)
                        resolveVaultJs(reqId, true, fp.toString())
                    } catch (e: Exception) {
                        resolveVaultJs(reqId, false, e.message ?: "获取变更指纹失败")
                    }
                }
                else -> resolveVaultJs(reqId, false, "未知方法: $method")
            }
        }
    }

    private inner class AndroidCompanionJs {
        @JavascriptInterface
        fun request(reqId: String, action: String, payloadJson: String) {
            if (!ensureTrustedOrigin()) {
                safeEvalMainJs(
                    "window.__WCF_COMPANION_RESOLVE__ && window.__WCF_COMPANION_RESOLVE__(${JSONObject.quote(reqId)}, false, '未授权来源');"
                )
                return
            }
            companionHost.dispatch(reqId, action, payloadJson)
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            if (!ensureTrustedOrigin()) return
            val cleaned = url.trim()
            if (!(cleaned.startsWith("https://") || cleaned.startsWith("http://"))) return
            runOnUiThread { openExternalCustomTab(cleaned) }
        }

        @JavascriptInterface
        fun openLogin(url: String, platform: String, title: String) {
            if (!ensureTrustedOrigin()) return
            runOnUiThread {
                val i = Intent(this@MainActivity, LoginWebViewActivity::class.java).apply {
                    putExtra(LoginWebViewActivity.EXTRA_URL, url)
                    putExtra(LoginWebViewActivity.EXTRA_PLATFORM, platform)
                    putExtra(LoginWebViewActivity.EXTRA_TITLE, title)
                }
                loginSheetLauncher.launch(i)
            }
        }

        @JavascriptInterface
        fun openServerSettings() {
            if (!ensureTrustedOrigin()) return
            runOnUiThread { showServerUrlDialog() }
        }

        @JavascriptInterface
        fun hardReloadApp() {
            if (!ensureTrustedOrigin()) return
            runOnUiThread {
                if (isDestroyedFlag || isFinishing || isDestroyed) return@runOnUiThread
                val now = System.currentTimeMillis()
                if (now - lastHardReloadMs < 1200L) return@runOnUiThread
                lastHardReloadMs = now
                KeepAliveService.setActive(this@MainActivity, false)
                loadAppUrl(clearHttpCache = true, cacheBust = true)
            }
        }

        @JavascriptInterface
        fun setKeepAlive(active: Boolean, statusText: String) {
            if (!ensureTrustedOrigin()) return
            runOnUiThread {
                if (active && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.POST_NOTIFICATIONS
                    ) == PackageManager.PERMISSION_GRANTED
                    if (!granted) {
                        notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
                KeepAliveService.setActive(this@MainActivity, active, statusText)
            }
        }
    }

    private inner class AndroidFilesJs {
        @JavascriptInterface
        fun saveBase64File(filename: String, mime: String, base64Data: String, share: Boolean) {
            if (!ensureTrustedOrigin()) return
            scope.launch(Dispatchers.IO) {
                try {
                    val prepared = FileShareBridge.prepareFile(this@MainActivity, filename, mime, base64Data)
                    withContext(Dispatchers.Main) {
                        FileShareBridge.presentExport(this@MainActivity, prepared, share)
                    }
                } catch (e: Exception) {
                    withContext(Dispatchers.Main) {
                        Toast.makeText(this@MainActivity, "导出文件失败: ${e.message}", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
    }

    private inner class AndroidBiometricJs {
        @JavascriptInterface
        fun isAvailable(): Boolean = ensureTrustedOrigin() && biometricVaultKey.isAvailable()

        @JavascriptInterface
        fun hasCredential(username: String): Boolean =
            ensureTrustedOrigin() && biometricVaultKey.hasCredential(username)

        @JavascriptInterface
        fun clearCredential(username: String) {
            if (!ensureTrustedOrigin()) return
            biometricVaultKey.clearCredential(username)
        }

        @JavascriptInterface
        fun enrollCredential(reqId: String, username: String, secondPassword: String) {
            if (!ensureTrustedOrigin()) {
                resolveBioJs(reqId, false, "未授权来源")
                return
            }
            runOnUiThread {
                biometricVaultKey.enroll(username, secondPassword) { ok, msg ->
                    resolveBioJs(reqId, ok, msg)
                }
            }
        }

        @JavascriptInterface
        fun unlockCredential(reqId: String, username: String) {
            if (!ensureTrustedOrigin()) {
                resolveBioJs(reqId, false, "未授权来源")
                return
            }
            runOnUiThread {
                biometricVaultKey.unlock(username) { ok, valOrErr ->
                    resolveBioJs(reqId, ok, valOrErr)
                }
            }
        }
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()
}
