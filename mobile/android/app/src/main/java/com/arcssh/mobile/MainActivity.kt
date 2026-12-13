package com.arcssh.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.net.URLDecoder
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private lateinit var rootContainer: FrameLayout
    private lateinit var webViewContainer: FrameLayout
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var errorOverlay: LinearLayout
    private lateinit var errorDetailView: TextView

    private var webView: WebView? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var sessionWatcherJob: Job? = null

    private var lastBackPressAtMs: Long = 0L
    private var notificationPermissionRequested: Boolean = false
    private var isLightTheme: Boolean = false

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult

        if (result.resultCode != RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clipData = data.clipData
        if (clipData != null) {
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }

        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            SshSessionForegroundService.ensureRunningIfActive(this)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT)
        )
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }

        ensureDownloadNotificationChannel()
        SshSessionForegroundService.ensureNotificationChannel(this)

        buildContentLayout()
        applySystemBarsTheme("dark")
        installWindowInsetsHandling()
        installBackPressHandler()

        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        bootstrapCoreAndWebView()
    }

    override fun onStart() {
        super.onStart()
        startForegroundSessionWatcher()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    override fun onPause() {
        // Check while still transitioning out of foreground so active SSH sessions stay protected.
        if (CoreNative.activeSessionCount() > 0) {
            SshSessionForegroundService.ensureRunningIfActive(this)
        }
        webView?.onPause()
        super.onPause()
    }

    override fun onStop() {
        sessionWatcherJob?.cancel()
        sessionWatcherJob = null
        super.onStop()
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        sessionWatcherJob?.cancel()
        sessionWatcherJob = null

        webView?.let { wv ->
            wv.removeJavascriptInterface(JS_BRIDGE_NAME)
            wv.stopLoading()
            wv.webChromeClient = null
            wv.webViewClient = WebViewClient()
            (wv.parent as? ViewGroup)?.removeView(wv)
            wv.destroy()
        }
        webView = null

        // Only stop the embedded Go Core when finishing with no active SSH sessions.
        if (isFinishing && CoreNative.activeSessionCount() <= 0) {
            SshSessionForegroundService.stopIfRunning(this)
            CoreNative.stop()
        }

        activityScope.cancel()
        super.onDestroy()
    }

    private fun buildContentLayout() {
        val bgDark = ContextCompat.getColor(this, R.color.arcssh_bg_dark)
        val textPrimary = ContextCompat.getColor(this, R.color.arcssh_text_primary)
        val textSecondary = ContextCompat.getColor(this, R.color.arcssh_text_secondary)

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgDark)
        }

        webViewContainer = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgDark)
        }
        rootContainer.addView(webViewContainer)

        val dp16 = dpToPx(16)
        val dp24 = dpToPx(24)

        loadingOverlay = LinearLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(bgDark)
            setPadding(dp24, dp24, dp24, dp24)

            addView(ProgressBar(this@MainActivity).apply {
                isIndeterminate = true
            })
            addView(TextView(this@MainActivity).apply {
                text = getString(R.string.startup_loading)
                setTextColor(textSecondary)
                textSize = 14f
                setPadding(0, dp16, 0, 0)
            })
        }
        rootContainer.addView(loadingOverlay)

        errorDetailView = TextView(this).apply {
            setTextColor(textSecondary)
            textSize = 13f
            gravity = Gravity.CENTER
            setPadding(0, dpToPx(12), 0, dp24)
        }

        errorOverlay = LinearLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(bgDark)
            setPadding(dp24, dp24, dp24, dp24)
            visibility = View.GONE

            addView(TextView(this@MainActivity).apply {
                text = getString(R.string.startup_error_title)
                setTextColor(textPrimary)
                textSize = 17f
                gravity = Gravity.CENTER
            })
            addView(errorDetailView)
            addView(Button(this@MainActivity).apply {
                text = getString(R.string.startup_retry)
                setOnClickListener { bootstrapCoreAndWebView() }
            })
        }
        rootContainer.addView(errorOverlay)

        setContentView(rootContainer)
    }

    private fun installWindowInsetsHandling() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val safeMask = WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime()
            val bars = insets.getInsets(safeMask)
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(rootContainer)
    }

    private fun installBackPressHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = webView
                if (wv != null && wv.canGoBack()) {
                    wv.goBack()
                    return
                }

                val activeSessions = CoreNative.activeSessionCount()
                if (activeSessions > 0) {
                    SshSessionForegroundService.ensureRunningIfActive(this@MainActivity)
                    Toast.makeText(
                        this@MainActivity,
                        getString(R.string.back_press_background_hint, activeSessions),
                        Toast.LENGTH_SHORT
                    ).show()
                    moveTaskToBack(true)
                    return
                }

                val now = System.currentTimeMillis()
                if (now - lastBackPressAtMs <= BACK_EXIT_WINDOW_MS) {
                    finish()
                } else {
                    lastBackPressAtMs = now
                    Toast.makeText(
                        this@MainActivity,
                        getString(R.string.back_press_exit_hint),
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }
        })
    }

    private fun bootstrapCoreAndWebView() {
        loadingOverlay.visibility = View.VISIBLE
        errorOverlay.visibility = View.GONE

        activityScope.launch {
            val startResult = withContext(Dispatchers.IO) {
                runCatching { CoreNative.ensureStarted(applicationContext) }
            }

            startResult.onSuccess { started ->
                ensureWebViewCreated()
                webView?.loadUrl(started.url)
            }.onFailure { err ->
                Log.e(TAG, "Core startup failed", err)
                loadingOverlay.visibility = View.GONE
                errorDetailView.text = err.message ?: err.javaClass.simpleName
                errorOverlay.visibility = View.VISIBLE
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureWebViewCreated() {
        if (webView != null) return

        val bgColor = ContextCompat.getColor(
            this,
            if (isLightTheme) R.color.arcssh_bg_light else R.color.arcssh_bg_dark
        )

        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(bgColor)
            overScrollMode = View.OVER_SCROLL_NEVER
            isFocusable = true
            isFocusableInTouchMode = true

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                mediaPlaybackRequiresUserGesture = false
                cacheMode = WebSettings.LOAD_DEFAULT
            }

            val cookieManager = CookieManager.getInstance()
            cookieManager.setAcceptCookie(true)
            cookieManager.setAcceptThirdPartyCookies(this, false)

            addJavascriptInterface(AndroidNativeBridge(), JS_BRIDGE_NAME)
            webViewClient = createWebViewClient()
            webChromeClient = createWebChromeClient()
            setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
                handleWebViewDownload(url, userAgent, contentDisposition, mimetype)
            }
        }

        webViewContainer.removeAllViews()
        webViewContainer.addView(wv)
        webView = wv
    }

    private fun createWebViewClient(): WebViewClient {
        return object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                if (isAllowedLoopbackUri(uri)) {
                    return false
                }
                openExternalUri(uri)
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                loadingOverlay.visibility = View.GONE
                errorOverlay.visibility = View.GONE
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?
            ): Boolean {
                Log.w(TAG, "WebView render process gone (didCrash=${detail?.didCrash()}); recreating")
                val old = webView
                webView = null
                if (old != null) {
                    (old.parent as? ViewGroup)?.removeView(old)
                    old.destroy()
                }
                val currentUrl = CoreNative.currentStartResult()?.url
                if (!currentUrl.isNullOrEmpty()) {
                    ensureWebViewCreated()
                    webView?.loadUrl(currentUrl)
                } else {
                    bootstrapCoreAndWebView()
                }
                return true
            }
        }
    }

    private fun createWebChromeClient(): WebChromeClient {
        return object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback

                val allowMultiple =
                    fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val acceptTypes = fileChooserParams?.acceptTypes
                    ?.map { it.trim() }
                    ?.filter { it.isNotEmpty() }
                    .orEmpty()

                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (acceptTypes.size == 1 && acceptTypes[0].contains('/')) {
                        acceptTypes[0]
                    } else {
                        "*/*"
                    }
                    if (acceptTypes.size > 1) {
                        val validMimes = acceptTypes.filter { it.contains('/') }
                        if (validMimes.isNotEmpty()) {
                            putExtra(Intent.EXTRA_MIME_TYPES, validMimes.toTypedArray())
                        }
                    }
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                }

                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (e: ActivityNotFoundException) {
                    Log.w(TAG, "No file picker available on device", e)
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = null
                    false
                }
            }
        }
    }

    private fun isAllowedLoopbackUri(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http") return false
        val host = uri.host?.lowercase() ?: return false
        if (host != "127.0.0.1" && host != "localhost") return false
        val expectedPort = CoreNative.currentPort()
        return expectedPort in 1..65535 && uri.port == expectedPort
    }

    private fun openExternalUri(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to open external URI: $uri", t)
        }
    }

    private fun handleWebViewDownload(
        url: String,
        userAgent: String?,
        contentDisposition: String?,
        mimetype: String?
    ) {
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return
        if (!isAllowedLoopbackUri(uri)) {
            // Never attach local loopback session cookies to non-loopback URLs.
            openExternalUri(uri)
            return
        }

        val cookieHeader = try {
            CookieManager.getInstance().getCookie(url)
        } catch (_: Throwable) {
            null
        }

        val initialName = extractSafeFileName(url, contentDisposition, mimetype)
        Toast.makeText(
            this,
            getString(R.string.download_started, initialName),
            Toast.LENGTH_SHORT
        ).show()

        activityScope.launch(Dispatchers.IO) {
            val result = runCatching {
                streamDownloadToArcSshFolder(
                    url = url,
                    cookieHeader = cookieHeader,
                    userAgent = userAgent,
                    initialDisposition = contentDisposition,
                    initialMimeType = mimetype
                )
            }

            withContext(Dispatchers.Main) {
                result.onSuccess { saved ->
                    postDownloadResultNotification(
                        success = true,
                        fileName = saved.fileName,
                        mimeType = saved.mimeType,
                        contentUri = saved.contentUri,
                        errorMessage = null
                    )
                }.onFailure { err ->
                    Log.e(TAG, "SFTP download failed", err)
                    postDownloadResultNotification(
                        success = false,
                        fileName = initialName,
                        mimeType = null,
                        contentUri = null,
                        errorMessage = err.message ?: err.javaClass.simpleName
                    )
                }
            }
        }
    }

    private data class SavedDownload(
        val fileName: String,
        val mimeType: String,
        val contentUri: Uri?
    )

    private fun streamDownloadToArcSshFolder(
        url: String,
        cookieHeader: String?,
        userAgent: String?,
        initialDisposition: String?,
        initialMimeType: String?
    ): SavedDownload {
        val baseUrl = CoreNative.currentBaseUrl()
        val loopbackToken = CoreNative.currentStartResult()?.token
        val conn = (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = 10_000
            readTimeout = 60_000
            if (!cookieHeader.isNullOrEmpty()) {
                setRequestProperty("Cookie", cookieHeader)
            }
            if (!loopbackToken.isNullOrEmpty()) {
                setRequestProperty("X-ArcSSH-Token", loopbackToken)
            }
            if (!userAgent.isNullOrEmpty()) {
                setRequestProperty("User-Agent", userAgent)
            }
            if (!baseUrl.isNullOrEmpty()) {
                setRequestProperty("Origin", baseUrl)
            }
        }

        try {
            val status = conn.responseCode
            if (status !in 200..299) {
                val errBody = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                throw IOException(errBody?.takeIf { it.isNotBlank() } ?: "HTTP $status")
            }

            val headerDisposition = conn.getHeaderField("Content-Disposition") ?: initialDisposition
            val headerMime = conn.contentType?.substringBefore(';')?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: initialMimeType?.takeIf { it.isNotBlank() }
                ?: "application/octet-stream"
            val fileName = extractSafeFileName(url, headerDisposition, headerMime)

            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                saveToMediaStoreDownloads(conn, fileName, headerMime)
            } else {
                saveToLegacyDownloadsDir(conn, fileName, headerMime)
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun saveToMediaStoreDownloads(
        conn: HttpURLConnection,
        fileName: String,
        mimeType: String
    ): SavedDownload {
        val resolver = applicationContext.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(
                MediaStore.Downloads.RELATIVE_PATH,
                "${Environment.DIRECTORY_DOWNLOADS}/ArcSSH"
            )
            put(MediaStore.Downloads.IS_PENDING, 1)
        }

        val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Failed to create MediaStore download entry")

        try {
            val outStream: OutputStream = resolver.openOutputStream(itemUri)
                ?: throw IOException("Failed to open output stream for $itemUri")
            conn.inputStream.use { input ->
                outStream.use { output ->
                    input.copyTo(output, bufferSize = 64 * 1024)
                }
            }
            val doneValues = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(itemUri, doneValues, null, null)
            return SavedDownload(fileName = fileName, mimeType = mimeType, contentUri = itemUri)
        } catch (t: Throwable) {
            resolver.delete(itemUri, null, null)
            throw t
        }
    }

    private fun saveToLegacyDownloadsDir(
        conn: HttpURLConnection,
        fileName: String,
        mimeType: String
    ): SavedDownload {
        val baseDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
        val outDir = File(baseDir, "ArcSSH").apply { mkdirs() }
        val target = resolveUniqueFile(outDir, fileName)

        try {
            conn.inputStream.use { input ->
                FileOutputStream(target).use { output ->
                    input.copyTo(output, bufferSize = 64 * 1024)
                }
            }
            return SavedDownload(fileName = target.name, mimeType = mimeType, contentUri = null)
        } catch (t: Throwable) {
            target.delete()
            throw t
        }
    }

    private fun resolveUniqueFile(dir: File, desiredName: String): File {
        var candidate = File(dir, desiredName)
        if (!candidate.exists()) return candidate

        val dot = desiredName.lastIndexOf('.')
        val stem = if (dot > 0) desiredName.substring(0, dot) else desiredName
        val ext = if (dot > 0) desiredName.substring(dot) else ""
        for (i in 1..999) {
            candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${System.currentTimeMillis()}_$desiredName")
    }

    private fun extractSafeFileName(
        url: String,
        contentDisposition: String?,
        mimeType: String?
    ): String {
        var candidate: String? = null
        if (!contentDisposition.isNullOrBlank()) {
            val extMatch = Regex(
                "filename\\*\\s*=\\s*utf-8''([^;]+)",
                RegexOption.IGNORE_CASE
            ).find(contentDisposition)
            if (extMatch != null) {
                candidate = runCatching {
                    URLDecoder.decode(extMatch.groupValues[1].trim().trim('"'), "UTF-8")
                }.getOrNull()
            }
            if (candidate.isNullOrBlank()) {
                val plainMatch = Regex(
                    "filename\\s*=\\s*\"([^\"]+)\"",
                    RegexOption.IGNORE_CASE
                ).find(contentDisposition)
                    ?: Regex(
                        "filename\\s*=\\s*([^;\\s]+)",
                        RegexOption.IGNORE_CASE
                    ).find(contentDisposition)
                if (plainMatch != null) {
                    candidate = plainMatch.groupValues[1].trim().trim('"')
                }
            }
        }

        if (candidate.isNullOrBlank()) {
            val remotePath = runCatching { Uri.parse(url).getQueryParameter("path") }.getOrNull()
            if (!remotePath.isNullOrBlank()) {
                candidate = remotePath.substringAfterLast('/')
            }
        }

        val resolvedCandidate = candidate?.takeIf { it.isNotBlank() }
            ?: URLUtil.guessFileName(url, contentDisposition, mimeType).orEmpty()

        val cleaned = resolvedCandidate
            .replace('\\', '/')
            .substringAfterLast('/')
            .replace(Regex("[\\x00-\\x1F<>:\"|?*]"), "_")
            .trim()
            .trimStart('.')

        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
            "arcssh-download-${System.currentTimeMillis()}.bin"
        } else {
            cleaned
        }
    }

    private fun ensureDownloadNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(DOWNLOAD_CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            DOWNLOAD_CHANNEL_ID,
            getString(R.string.notif_channel_download_name),
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = getString(R.string.notif_channel_download_desc)
        }
        manager.createNotificationChannel(channel)
    }

    private fun postDownloadResultNotification(
        success: Boolean,
        fileName: String,
        mimeType: String?,
        contentUri: Uri?,
        errorMessage: String?
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            Toast.makeText(
                this,
                if (success) getString(R.string.download_completed_body, fileName)
                else getString(R.string.download_failed_body, fileName, errorMessage.orEmpty()),
                Toast.LENGTH_LONG
            ).show()
            return
        }

        val openIntent = if (success && contentUri != null) {
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, mimeType ?: "*/*")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        } else {
            Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }

        val notifId = downloadNotificationSeq.incrementAndGet()
        val pendingIntent = PendingIntent.getActivity(
            this,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, DOWNLOAD_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_ssh)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (success) {
            builder
                .setContentTitle(getString(R.string.download_completed_title))
                .setContentText(getString(R.string.download_completed_body, fileName))
        } else {
            builder
                .setContentTitle(getString(R.string.download_failed_title))
                .setContentText(
                    getString(R.string.download_failed_body, fileName, errorMessage.orEmpty())
                )
        }

        getSystemService(NotificationManager::class.java)?.notify(notifId, builder.build())
    }

    private fun startForegroundSessionWatcher() {
        if (sessionWatcherJob?.isActive == true) return
        sessionWatcherJob = activityScope.launch {
            while (isActive) {
                val active = withContext(Dispatchers.IO) { CoreNative.activeSessionCount() }
                if (active > 0) {
                    maybeRequestNotificationPermission()
                    SshSessionForegroundService.ensureRunningIfActive(this@MainActivity)
                }
                delay(SESSION_WATCH_INTERVAL_MS)
            }
        }
    }

    private fun maybeRequestNotificationPermission() {
        if (notificationPermissionRequested) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        notificationPermissionRequested = true
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun applySystemBarsTheme(mode: String) {
        val light = mode.equals("light", ignoreCase = true)
        isLightTheme = light

        val bgColor = ContextCompat.getColor(
            this,
            if (light) R.color.arcssh_bg_light else R.color.arcssh_bg_dark
        )
        rootContainer.setBackgroundColor(bgColor)
        webViewContainer.setBackgroundColor(bgColor)
        webView?.setBackgroundColor(bgColor)
        window.decorView.setBackgroundColor(bgColor)

        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = light
        controller.isAppearanceLightNavigationBars = light
    }

    private fun dpToPx(dp: Int): Int {
        return (dp * resources.displayMetrics.density).toInt()
    }

    /**
     * Native JS bridge exposed to the loopback WebView as `window.ArcSSHAndroid`.
     * Matches frontend/src/lib/platform.ts AndroidNativeBridge contract.
     */
    inner class AndroidNativeBridge {

        @JavascriptInterface
        fun setSystemBarsTheme(mode: String?) {
            val normalized = if (mode.equals("light", ignoreCase = true)) "light" else "dark"
            runOnUiThread {
                applySystemBarsTheme(normalized)
            }
        }

        @JavascriptInterface
        fun hapticTick() {
            runOnUiThread {
                val target = webView ?: window.decorView
                target.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            }
        }

        @JavascriptInterface
        fun copyText(text: String?) {
            if (text.isNullOrEmpty()) return
            runOnUiThread {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    ?: return@runOnUiThread
                clipboard.setPrimaryClip(ClipData.newPlainText("ArcSSH", text))
            }
        }

        @JavascriptInterface
        fun getPlatformInfo(): String {
            return JSONObject().apply {
                put("platform", "android")
                put("appId", BuildConfig.APPLICATION_ID)
                put("versionName", BuildConfig.VERSION_NAME)
                put("versionCode", BuildConfig.VERSION_CODE)
                put("sdkInt", Build.VERSION.SDK_INT)
                put("androidRelease", Build.VERSION.RELEASE)
                put("manufacturer", Build.MANUFACTURER)
                put("model", Build.MODEL)
                put("edgeToEdge", true)
                put("debug", BuildConfig.DEBUG)
            }.toString()
        }
    }

    companion object {
        private const val TAG = "ArcSSHMainActivity"
        private const val JS_BRIDGE_NAME = "ArcSSHAndroid"
        private const val DOWNLOAD_CHANNEL_ID = "arcssh_downloads"
        private const val SESSION_WATCH_INTERVAL_MS = 5_000L
        private const val BACK_EXIT_WINDOW_MS = 2_000L

        private val downloadNotificationSeq = AtomicInteger(2000)
    }
}
