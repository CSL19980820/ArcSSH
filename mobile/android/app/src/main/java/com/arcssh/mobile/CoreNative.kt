package com.arcssh.mobile

import android.content.Context
import android.content.pm.PackageManager
import android.content.res.AssetManager
import android.net.Uri
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL

/**
 * Thread-safe singleton bridge to the embedded Go Core (libarcsshcore.so via libarcssh_jni.so).
 */
object CoreNative {

    private const val TAG = "ArcSSHCoreNative"
    private const val ASSETS_WEB_ROOT = "web"
    private const val ASSETS_STAMP_FILE = ".arcssh-assets.sha256"

    data class StartResult(
        val url: String,
        val baseUrl: String,
        val port: Int,
        val token: String
    )

    private val lock = Any()

    @Volatile
    private var jniLoaded: Boolean = false

    @Volatile
    private var jniLoadError: String? = null

    @Volatile
    private var currentResult: StartResult? = null

    init {
        // Preload libarcsshcore.so if bundled so dlopen() inside libarcssh_jni.so resolves instantly.
        try {
            System.loadLibrary("arcsshcore")
        } catch (t: UnsatisfiedLinkError) {
            Log.w(TAG, "libarcsshcore.so preload skipped (will resolve dynamically via dlopen): ${t.message}")
        }

        try {
            System.loadLibrary("arcssh_jni")
            jniLoaded = true
        } catch (t: UnsatisfiedLinkError) {
            jniLoaded = false
            jniLoadError = t.message ?: "Failed to load libarcssh_jni.so"
            Log.e(TAG, "Failed to load libarcssh_jni.so", t)
        }
    }

    private external fun nativeIsLibraryAvailable(): Boolean
    private external fun nativeStart(dataDir: String, masterKeyHex: String, assetsDir: String): String
    private external fun nativeStop(): String
    private external fun nativeActiveSessions(): Int

    fun isCoreLibraryAvailable(): Boolean {
        if (!jniLoaded) return false
        return try {
            nativeIsLibraryAvailable()
        } catch (t: Throwable) {
            Log.w(TAG, "nativeIsLibraryAvailable check failed", t)
            false
        }
    }

    fun isRunning(): Boolean = currentResult != null

    fun currentStartResult(): StartResult? = currentResult

    fun currentBaseUrl(): String? = currentResult?.baseUrl

    fun currentPort(): Int = currentResult?.port ?: -1

    /**
     * Ensures frontend web assets are synced, unwraps the AndroidKeyStore master key in memory,
     * and starts the embedded Go Core loopback bridge once.
     */
    fun ensureStarted(context: Context): StartResult {
        currentResult?.let { return it }

        synchronized(lock) {
            currentResult?.let { return it }

            if (!jniLoaded) {
                throw IllegalStateException("JNI bridge library unavailable: ${jniLoadError ?: "unknown error"}")
            }

            val appCtx = context.applicationContext
            val dataDir = File(appCtx.filesDir, "arcssh").apply {
                if (!exists() && !mkdirs()) {
                    throw IOException("Failed to create ArcSSH data directory: $absolutePath")
                }
            }

            val assetsDir = syncWebAssetsIfNeeded(appCtx)
            val masterKeyHex = MasterKeyStore.loadOrCreateMasterKeyHex(appCtx)

            val rawJson = nativeStart(dataDir.absolutePath, masterKeyHex, assetsDir.absolutePath)
            val parsed = parseStartResponse(rawJson)
            currentResult = parsed
            Log.i(TAG, "Embedded Go Core started on 127.0.0.1:${parsed.port}")
            return parsed
        }
    }

    /**
     * Stops the embedded Go Core cleanly. Safe to call when not running.
     */
    fun stop(): Result<Unit> {
        synchronized(lock) {
            if (!jniLoaded) {
                currentResult = null
                return Result.success(Unit)
            }
            return try {
                val errText = nativeStop().trim()
                currentResult = null
                if (errText.isNotEmpty()) {
                    Result.failure(IllegalStateException(errText))
                } else {
                    Result.success(Unit)
                }
            } catch (t: Throwable) {
                currentResult = null
                Result.failure(t)
            }
        }
    }

    /**
     * Returns the current number of active SSH sessions (>= 0).
     */
    fun activeSessionCount(): Int {
        if (!jniLoaded || currentResult == null) {
            return 0
        }
        return try {
            nativeActiveSessions().coerceAtLeast(0)
        } catch (t: Throwable) {
            Log.w(TAG, "nativeActiveSessions failed", t)
            0
        }
    }

    /**
     * Disconnects all active SSH sessions via the authenticated loopback RPC bridge.
     * Uses Proxy.NO_PROXY so device VPN/HTTP proxy settings never intercept 127.0.0.1.
     */
    fun disconnectAllSessions(cookieHeader: String?): Int {
        val state = currentResult ?: return 0
        val effectiveCookie = cookieHeader?.takeIf { it.isNotBlank() }
        val token = state.token.takeIf { it.isNotBlank() }
        if (effectiveCookie == null && token == null) {
            Log.w(TAG, "Cannot disconnect sessions: neither cookie nor loopback token available")
            return 0
        }

        val listResp = postLoopbackApi(state.baseUrl, "ListSessions", "[]", effectiveCookie, token)
            ?: return 0
        val dataArray = listResp.optJSONArray("data") ?: JSONArray()
        var closedCount = 0
        for (i in 0 until dataArray.length()) {
            val item = dataArray.optJSONObject(i) ?: continue
            val sessionId = item.optString("sessionId", "").trim()
            if (sessionId.isEmpty()) continue
            val argsJson = JSONArray().put(sessionId).toString()
            if (postLoopbackApi(state.baseUrl, "CloseSession", argsJson, effectiveCookie, token) != null) {
                closedCount++
            }
        }
        return closedCount
    }

    private fun postLoopbackApi(
        baseUrl: String,
        method: String,
        argsJsonArray: String,
        cookieHeader: String?,
        loopbackToken: String?
    ): JSONObject? {
        var conn: HttpURLConnection? = null
        return try {
            val bodyBytes = """{"args":$argsJsonArray}""".toByteArray(Charsets.UTF_8)
            conn = (URL("$baseUrl/api/$method").openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 4000
                readTimeout = 8000
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Origin", baseUrl)
                if (!cookieHeader.isNullOrBlank()) {
                    setRequestProperty("Cookie", cookieHeader)
                }
                if (!loopbackToken.isNullOrBlank()) {
                    setRequestProperty("X-ArcSSH-Token", loopbackToken)
                }
                setFixedLengthStreamingMode(bodyBytes.size)
            }
            conn.outputStream.use { it.write(bodyBytes) }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val responseText = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                Log.w(TAG, "Loopback API $method failed ($status): $responseText")
                return null
            }
            if (responseText.isBlank()) JSONObject() else JSONObject(responseText)
        } catch (t: Throwable) {
            Log.w(TAG, "Loopback API $method error", t)
            null
        } finally {
            conn?.disconnect()
        }
    }

    private fun parseStartResponse(rawJson: String): StartResult {
        val trimmed = rawJson.trim()
        if (trimmed.isEmpty()) {
            throw IllegalStateException("ArcSSHStart returned an empty response")
        }
        val obj = try {
            JSONObject(trimmed)
        } catch (t: Throwable) {
            throw IllegalStateException("Invalid ArcSSHStart response: $trimmed", t)
        }

        val err = obj.optString("error", "").trim()
        if (err.isNotEmpty()) {
            throw IllegalStateException(err)
        }

        val url = obj.optString("url", "").trim()
        require(url.isNotEmpty()) { "ArcSSHStart response missing 'url'" }

        val uri = Uri.parse(url)
        val host = uri.host.orEmpty()
        require(host == "127.0.0.1" || host.equals("localhost", ignoreCase = true)) {
            "Refusing non-loopback core URL host: $host"
        }

        val portFromJson = obj.optInt("port", -1)
        val port = if (portFromJson in 1..65535) portFromJson else uri.port
        require(port in 1..65535) { "Invalid core loopback port: $port" }

        val token = obj.optString("token", "").trim().ifEmpty {
            uri.getQueryParameter("token").orEmpty()
        }
        val baseUrl = "http://127.0.0.1:$port"
        return StartResult(url = url, baseUrl = baseUrl, port = port, token = token)
    }

    /**
     * Incrementally extracts APK assets/web/ into noBackupFilesDir/web using a build stamp
     * so Go Core's static file server serves directly from local private storage.
     */
    private fun syncWebAssetsIfNeeded(context: Context): File {
        val assetManager = context.assets
        val targetDir = File(context.noBackupFilesDir, ASSETS_WEB_ROOT)
        val expectedStamp = readExpectedAssetStamp(context, assetManager)
        val installedStampFile = File(targetDir, ASSETS_STAMP_FILE)

        if (targetDir.isDirectory &&
            File(targetDir, "index.html").isFile &&
            installedStampFile.isFile &&
            installedStampFile.readText(Charsets.UTF_8).trim() == expectedStamp
        ) {
            return targetDir
        }

        val rootEntries = assetManager.list(ASSETS_WEB_ROOT)
        if (rootEntries.isNullOrEmpty()) {
            // Allow graceful startup error reporting if APK was assembled without frontend/dist.
            targetDir.mkdirs()
            Log.w(TAG, "APK assets/$ASSETS_WEB_ROOT is empty; frontend/dist was not bundled")
            return targetDir
        }

        val stagingDir = File(context.noBackupFilesDir, "${ASSETS_WEB_ROOT}.staging")
        val backupDir = File(context.noBackupFilesDir, "${ASSETS_WEB_ROOT}.old")
        if (stagingDir.exists()) stagingDir.deleteRecursively()
        if (backupDir.exists()) backupDir.deleteRecursively()
        stagingDir.mkdirs()

        copyAssetTree(assetManager, ASSETS_WEB_ROOT, stagingDir)
        File(stagingDir, ASSETS_STAMP_FILE).writeText(expectedStamp, Charsets.UTF_8)

        if (targetDir.exists() && !targetDir.renameTo(backupDir)) {
            targetDir.deleteRecursively()
        }
        if (!stagingDir.renameTo(targetDir)) {
            if (backupDir.exists()) {
                backupDir.renameTo(targetDir)
            }
            throw IOException("Failed to swap extracted web assets into ${targetDir.absolutePath}")
        }
        if (backupDir.exists()) {
            backupDir.deleteRecursively()
        }

        Log.i(TAG, "Extracted web assets to ${targetDir.absolutePath} (stamp=$expectedStamp)")
        return targetDir
    }

    private fun readExpectedAssetStamp(context: Context, assetManager: AssetManager): String {
        return try {
            assetManager.open("$ASSETS_WEB_ROOT/$ASSETS_STAMP_FILE")
                .bufferedReader(Charsets.UTF_8)
                .use { it.readText().trim() }
                .ifEmpty { fallbackAssetStamp(context) }
        } catch (_: IOException) {
            fallbackAssetStamp(context)
        }
    }

    private fun fallbackAssetStamp(context: Context): String {
        val lastUpdate = try {
            val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    context.packageName,
                    PackageManager.PackageInfoFlags.of(0)
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(context.packageName, 0)
            }
            pkgInfo.lastUpdateTime
        } catch (_: Throwable) {
            0L
        }
        return "${BuildConfig.VERSION_NAME}:${BuildConfig.VERSION_CODE}:$lastUpdate"
    }

    private fun copyAssetTree(assetManager: AssetManager, assetPath: String, destDir: File) {
        val children = assetManager.list(assetPath) ?: return
        for (name in children) {
            val childAssetPath = "$assetPath/$name"
            val grandChildren = assetManager.list(childAssetPath)
            if (!grandChildren.isNullOrEmpty()) {
                val subDir = File(destDir, name)
                subDir.mkdirs()
                copyAssetTree(assetManager, childAssetPath, subDir)
            } else {
                try {
                    assetManager.open(childAssetPath).use { input ->
                        val outFile = File(destDir, name)
                        outFile.parentFile?.mkdirs()
                        FileOutputStream(outFile).use { output ->
                            input.copyTo(output, bufferSize = 16 * 1024)
                        }
                    }
                } catch (_: IOException) {
                    // Empty subdirectory inside assets; safe to ignore.
                }
            }
        }
    }
}
