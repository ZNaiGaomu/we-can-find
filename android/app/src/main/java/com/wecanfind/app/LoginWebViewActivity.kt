package com.wecanfind.app

import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.PixelCopy
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.FileOutputStream

/**
 * In-app source login & human-verification page.
 * Solves mobile login pain points:
 * - Blocks forced native-app redirects (xhsdiscover://, bilibili://, zhihu://, intent://)
 * - 1-tap Mobile/Desktop UA toggle (use Mobile UA for SMS login, Desktop UA for full web session)
 * - 1-tap Save Page Screenshot/QR to Gallery (when a site insists on QR scan)
 * - 1-tap "✓ 我已登录 · 同步返回" button that flushes CookieManager and triggers instant auto-sync!
 */
class LoginWebViewActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var urlSubtitle: TextView
    private lateinit var uaToggleBtn: TextView
    private lateinit var fitZoomBtn: TextView
    private var useMobileUa: Boolean = true
    private var platformKey: String = ""
    private val uiHandler = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val rawUrl = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        val targetUrl = if (rawUrl.startsWith("https://") || rawUrl.startsWith("http://")) rawUrl else "https://www.zhihu.com"
        platformKey = intent.getStringExtra(EXTRA_PLATFORM)?.trim().orEmpty()
        val sourceTitle = intent.getStringExtra(EXTRA_TITLE)?.trim().orEmpty().ifEmpty { "登录原站" }
        // Default to Mobile UA so users get friendly SMS/password login forms on phones; 1-tap switches to Desktop UA
        useMobileUa = intent.getBooleanExtra(EXTRA_START_MOBILE_UA, true)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.WHITE)
        }

        // Top toolbar
        val toolbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            setPadding(dp(10), dp(8), dp(10), dp(8))
            elevation = dp(2).toFloat()
        }

        val closeBtn = TextView(this).apply {
            text = "✕"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            setTextColor(Color.parseColor("#334155"))
            gravity = Gravity.CENTER
            setPadding(dp(8), dp(6), dp(10), dp(6))
            setOnClickListener {
                setResult(RESULT_CANCELED)
                finish()
            }
        }

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val titleTv = TextView(this).apply {
            text = sourceTitle
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.parseColor("#132238"))
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        urlSubtitle = TextView(this).apply {
            text = targetUrl
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            setTextColor(Color.parseColor("#64748B"))
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        titleCol.addView(titleTv)
        titleCol.addView(urlSubtitle)

        val doneBtn = makePillButton("✓ 已登录·同步", "#0D9488", "#FFFFFF") {
            CookieHelper.flush()
            val data = Intent().apply { putExtra(EXTRA_PLATFORM, platformKey) }
            setResult(RESULT_OK, data)
            finish()
        }

        toolbar.addView(closeBtn)
        toolbar.addView(titleCol)
        toolbar.addView(doneBtn)

        // Secondary helper strip: UA switcher + Fit/Zoom reset + Save QR screenshot
        val helperStrip = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#F1F5FB"))
            setPadding(dp(10), dp(6), dp(10), dp(6))
        }
        uaToggleBtn = makePillButton(
            if (useMobileUa) "移动版 ⇄" else "电脑版 ⇄",
            "#FFFFFF",
            "#1D4ED8",
            strokeHex = "#BFDBFE"
        ) {
            useMobileUa = !useMobileUa
            webView.settings.userAgentString = if (useMobileUa) AppConfig.MOBILE_UA else AppConfig.DESKTOP_UA
            webView.settings.useWideViewPort = true
            webView.settings.loadWithOverviewMode = true
            webView.setInitialScale(0)
            uaToggleBtn.text = if (useMobileUa) "移动版 ⇄" else "电脑版 ⇄"
            fitZoomBtn.visibility = if (useMobileUa) View.GONE else View.VISIBLE
            Toast.makeText(
                this,
                if (useMobileUa) "已切至移动版（推荐短信登录）" else "已切至电脑版（已自动缩放适配全屏，支持双指缩放与左右拖动）",
                Toast.LENGTH_SHORT
            ).show()
            val curHost = runCatching { Uri.parse(webView.url).host?.lowercase() }.getOrNull() ?: ""
            if (!useMobileUa && curHost.startsWith("m.")) {
                // Escape mobile-only subdomain (e.g. m.bilibili.com / m.zhihu.com) back to desktop targetUrl
                webView.loadUrl(targetUrl)
            } else {
                webView.reload()
            }
        }
        fitZoomBtn = makePillButton("适配全屏", "#FFFFFF", "#0F766E", strokeHex = "#99F6E4") {
            applyDesktopViewportFit(webView)
            Toast.makeText(this, "已复位桌面整页视图（可双指放大扫码或拖动左右边缘）", Toast.LENGTH_SHORT).show()
        }.apply {
            visibility = if (useMobileUa) View.GONE else View.VISIBLE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(6) }
        }
        val qrBtn = makePillButton("存二维码截图", "#FFFFFF", "#334155", strokeHex = "#CBD5E1") {
            saveCurrentPageSnapshotToGallery()
        }.apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(6) }
        }
        val hintTv = TextView(this).apply {
            text = "防跳App"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            setTextColor(Color.parseColor("#64748B"))
            gravity = Gravity.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        helperStrip.addView(uaToggleBtn)
        helperStrip.addView(fitZoomBtn)
        helperStrip.addView(qrBtn)
        helperStrip.addView(hintTv)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(2))
        }

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.setSupportZoom(true)
            settings.builtInZoomControls = true
            settings.displayZoomControls = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.userAgentString = if (useMobileUa) AppConfig.MOBILE_UA else AppConfig.DESKTOP_UA
            // Always enable wide viewport + overview mode so desktop login modals shrink-to-fit & pan edge-to-edge!
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            isHorizontalScrollBarEnabled = true
            isVerticalScrollBarEnabled = true

            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)

            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                    progressBar.progress = newProgress
                    progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val u = request.url?.toString() ?: return false
                    if (AppConfig.isBlockedAppScheme(u)) {
                        return true // keep login strictly inside WebView so cookies persist!
                    }
                    return false
                }

                override fun onPageCommitVisible(view: WebView, url: String?) {
                    if (!useMobileUa) applyDesktopViewportFit(view)
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    if (!url.isNullOrBlank()) urlSubtitle.text = url
                    CookieHelper.flush()
                    if (!useMobileUa) {
                        applyDesktopViewportFit(view)
                        // Re-apply after SPA hydration (Zhihu / XHS / Bilibili often rewrite viewport after load)
                        uiHandler.postDelayed({
                            if (!isFinishing && !isDestroyed && !useMobileUa) {
                                applyDesktopViewportFit(view)
                            }
                        }, 450)
                    } else {
                        unlockMobileZoom(view)
                    }
                }
            }
        }

        root.addView(toolbar)
        root.addView(helperStrip)
        root.addView(progressBar)
        root.addView(webView)
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack()
                else {
                    setResult(RESULT_CANCELED)
                    finish()
                }
            }
        })

        webView.loadUrl(targetUrl)
    }

    private fun saveCurrentPageSnapshotToGallery() {
        val w = webView.width
        val h = webView.height
        if (w <= 0 || h <= 0) return

        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val loc = IntArray(2)
        webView.getLocationInWindow(loc)
        val rect = Rect(loc[0], loc[1], loc[0] + w, loc[1] + h)
        try {
            // PixelCopy (API 26+) captures exact visible scrolled viewport & hardware-accelerated QR canvases cleanly
            PixelCopy.request(window, rect, bmp, { copyResult ->
                if (copyResult == PixelCopy.SUCCESS) {
                    persistOrShareSnapshot(bmp)
                } else {
                    val canvas = Canvas(bmp)
                    canvas.translate(-webView.scrollX.toFloat(), -webView.scrollY.toFloat())
                    webView.draw(canvas)
                    persistOrShareSnapshot(bmp)
                }
            }, Handler(Looper.getMainLooper()))
        } catch (_e: Exception) {
            runCatching {
                val canvas = Canvas(bmp)
                canvas.translate(-webView.scrollX.toFloat(), -webView.scrollY.toFloat())
                webView.draw(canvas)
                persistOrShareSnapshot(bmp)
            }.onFailure { err ->
                bmp.recycle()
                Toast.makeText(this, "保存截图失败: ${err.message}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun persistOrShareSnapshot(bmp: Bitmap) {
        val filename = "we-can-find_login_${System.currentTimeMillis()}.png"
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, filename)
                    put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                    put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/we-can-find")
                    put(MediaStore.Images.Media.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("无法创建相册图片")
                contentResolver.openOutputStream(uri)?.use { out ->
                    bmp.compress(Bitmap.CompressFormat.PNG, 95, out)
                }
                val doneVals = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
                contentResolver.update(uri, doneVals, null, null)
                Toast.makeText(this, "已保存当前页面截图到相册，可去原 App 选图扫码", Toast.LENGTH_LONG).show()
            } else {
                // Zero-permission fallback on Android 8-9: export via FileProvider share sheet (no WRITE_EXTERNAL_STORAGE needed!)
                val exportDir = File(cacheDir, "exports").apply { mkdirs() }
                val outFile = File(exportDir, filename)
                FileOutputStream(outFile).use { out ->
                    bmp.compress(Bitmap.CompressFormat.PNG, 95, out)
                }
                val contentUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", outFile)
                val share = Intent(Intent.ACTION_SEND).apply {
                    type = "image/png"
                    putExtra(Intent.EXTRA_STREAM, contentUri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivity(Intent.createChooser(share, "保存或发送二维码截图"))
            }
        } catch (e: Exception) {
            Toast.makeText(this, "保存截图失败: ${e.message}", Toast.LENGTH_SHORT).show()
        } finally {
            bmp.recycle()
        }
    }

    private fun applyDesktopViewportFit(view: WebView) {
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val viewPx = if (view.width > 0) view.width else resources.displayMetrics.widthPixels
        val viewCssW = (viewPx / density).coerceAtLeast(320f)
        val desktopW = 1024f
        val fitScale = (viewCssW / desktopW).coerceIn(0.28f, 1.0f)
        val scaleStr = String.format(java.util.Locale.US, "%.3f", fitScale)
        // Override desktop pages that hardcode width=device-width (e.g. Zhihu signin) so centered 740px login cards
        // fit 100% inside the phone viewport (complete QR code + complete SMS form) with full pinch-zoom & L/R panning!
        val js = """
            (function() {
              try {
                var metas = document.querySelectorAll('meta[name="viewport"]');
                var m = metas.length ? metas[0] : null;
                for (var i = 1; i < metas.length; i++) metas[i].remove();
                if (!m) {
                  m = document.createElement('meta');
                  m.name = 'viewport';
                  (document.head || document.documentElement).appendChild(m);
                }
                m.setAttribute('content', 'width=1024, initial-scale=$scaleStr, minimum-scale=0.2, maximum-scale=4.0, user-scalable=yes');
                var st = document.getElementById('__wcf_desk_fit__');
                if (!st) {
                  st = document.createElement('style');
                  st.id = '__wcf_desk_fit__';
                  (document.head || document.documentElement).appendChild(st);
                }
                st.textContent = 'html, body { min-width: 1024px !important; overflow-x: auto !important; }';
              } catch (_e) {}
            })();
        """.trimIndent()
        runCatching { view.evaluateJavascript(js, null) }
    }

    private fun unlockMobileZoom(view: WebView) {
        val js = """
            (function() {
              try {
                var st = document.getElementById('__wcf_desk_fit__');
                if (st) st.remove();
                var m = document.querySelector('meta[name="viewport"]');
                if (m) {
                  var c = m.getAttribute('content') || '';
                  if (/user-scalable\s*=\s*(no|0)/i.test(c) || /maximum-scale\s*=\s*1(\.0)?\b/i.test(c)) {
                    m.setAttribute('content', 'width=device-width, initial-scale=1.0, minimum-scale=0.5, maximum-scale=3.0, user-scalable=yes');
                  }
                }
              } catch (_e) {}
            })();
        """.trimIndent()
        runCatching { view.evaluateJavascript(js, null) }
    }

    override fun onDestroy() {
        uiHandler.removeCallbacksAndMessages(null)
        CookieHelper.flush()
        runCatching {
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun makePillButton(
        label: String,
        bgHex: String,
        fgHex: String,
        strokeHex: String? = null,
        onClick: () -> Unit
    ): TextView {
        return TextView(this).apply {
            text = label
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.parseColor(fgHex))
            setPadding(dp(11), dp(6), dp(11), dp(6))
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(Color.parseColor(bgHex))
                if (strokeHex != null) setStroke(dp(1), Color.parseColor(strokeHex))
            }
            setOnClickListener { onClick() }
        }
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    companion object {
        const val EXTRA_URL = "extra_url"
        const val EXTRA_PLATFORM = "extra_platform"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_START_MOBILE_UA = "extra_start_mobile_ua"
    }
}
