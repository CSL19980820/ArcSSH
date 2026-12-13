package com.arcssh.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Android 14/15 compliant foreground service (foregroundServiceType="dataSync") that keeps
 * active SSH sessions alive in the background with a low-priority persistent notification.
 *
 * Polls CoreNative.activeSessionCount() every 5 seconds and automatically stops itself when
 * the active session count drops to zero.
 */
class SshSessionForegroundService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var pollJob: Job? = null
    private var lastDisplayedCount: Int = -1

    override fun onCreate() {
        super.onCreate()
        isServiceRunning = true
        ensureNotificationChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START
        val currentCount = CoreNative.activeSessionCount()

        // Always enter foreground immediately when started via startForegroundService()
        // to satisfy Android's strict 5-second foreground start SLA.
        val initialDisplayCount = currentCount.coerceAtLeast(1)
        enterForeground(initialDisplayCount)
        lastDisplayedCount = initialDisplayCount

        when (action) {
            ACTION_STOP -> {
                stopKeepAlive()
                return START_NOT_STICKY
            }

            ACTION_DISCONNECT_ALL -> {
                handleDisconnectAll()
                return START_NOT_STICKY
            }

            else -> {
                if (currentCount <= 0) {
                    stopKeepAlive()
                    return START_NOT_STICKY
                }
                startPollingLoop()
                return START_NOT_STICKY
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        isServiceRunning = false
        pollJob?.cancel()
        pollJob = null
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun startPollingLoop() {
        if (pollJob?.isActive == true) return
        pollJob = serviceScope.launch {
            while (isActive) {
                delay(POLL_INTERVAL_MS)
                val count = CoreNative.activeSessionCount()
                if (count <= 0) {
                    Log.i(TAG, "Active SSH session count reached 0; stopping foreground service")
                    stopKeepAlive()
                    break
                }
                if (count != lastDisplayedCount) {
                    lastDisplayedCount = count
                    updateNotification(count)
                }
            }
        }
    }

    private fun handleDisconnectAll() {
        serviceScope.launch {
            try {
                val baseUrl = CoreNative.currentBaseUrl()
                val cookie = if (!baseUrl.isNullOrEmpty()) {
                    try {
                        CookieManager.getInstance().getCookie(baseUrl)
                    } catch (_: Throwable) {
                        null
                    }
                } else {
                    null
                }
                val closed = CoreNative.disconnectAllSessions(cookie)
                Log.i(TAG, "Notification action disconnected $closed SSH session(s)")
                sendBroadcast(
                    Intent(ACTION_SESSIONS_DISCONNECTED).setPackage(packageName)
                )
            } catch (t: Throwable) {
                Log.w(TAG, "Failed to disconnect all SSH sessions from notification action", t)
            } finally {
                delay(400)
                val remaining = CoreNative.activeSessionCount()
                if (remaining <= 0) {
                    stopKeepAlive()
                } else {
                    lastDisplayedCount = remaining
                    updateNotification(remaining)
                    startPollingLoop()
                }
            }
        }
    }

    private fun stopKeepAlive() {
        pollJob?.cancel()
        pollJob = null
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun enterForeground(sessionCount: Int) {
        val notification = buildNotification(sessionCount)
        val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgType)
    }

    private fun updateNotification(sessionCount: Int) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, buildNotification(sessionCount))
    }

    private fun buildNotification(sessionCount: Int): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPendingIntent = PendingIntent.getActivity(
            this,
            REQ_OPEN_APP,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val disconnectIntent = Intent(this, SshSessionForegroundService::class.java).apply {
            action = ACTION_DISCONNECT_ALL
        }
        val disconnectPendingIntent = PendingIntent.getService(
            this,
            REQ_DISCONNECT_ALL,
            disconnectIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val contentText = if (sessionCount == 1) {
            getString(R.string.notif_session_content_single)
        } else {
            getString(R.string.notif_session_content_plural, sessionCount)
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_ssh)
            .setContentTitle(getString(R.string.notif_session_title))
            .setContentText(contentText)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(openPendingIntent)
            .addAction(
                0,
                getString(R.string.notif_session_action_disconnect_all),
                disconnectPendingIntent
            )
            .build()
    }

    companion object {
        private const val TAG = "ArcSSHKeepAliveSvc"
        private const val CHANNEL_ID = "arcssh_active_sessions"
        private const val NOTIFICATION_ID = 1001
        private const val POLL_INTERVAL_MS = 5_000L
        private const val REQ_OPEN_APP = 101
        private const val REQ_DISCONNECT_ALL = 102

        const val ACTION_START = "com.arcssh.mobile.action.KEEPALIVE_START"
        const val ACTION_DISCONNECT_ALL = "com.arcssh.mobile.action.DISCONNECT_ALL"
        const val ACTION_STOP = "com.arcssh.mobile.action.KEEPALIVE_STOP"
        const val ACTION_SESSIONS_DISCONNECTED = "com.arcssh.mobile.broadcast.SESSIONS_DISCONNECTED"

        @Volatile
        private var isServiceRunning: Boolean = false

        fun ensureNotificationChannel(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.notif_channel_session_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = context.getString(R.string.notif_channel_session_desc)
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            }
            manager.createNotificationChannel(channel)
        }

        /**
         * Starts the foreground keep-alive service when active sessions > 0 and it is not already running.
         * Call while the app is in the foreground to comply with Android 12+ background FGS restrictions.
         */
        fun ensureRunningIfActive(context: Context) {
            if (isServiceRunning) return
            if (CoreNative.activeSessionCount() <= 0) return

            val intent = Intent(context.applicationContext, SshSessionForegroundService::class.java).apply {
                action = ACTION_START
            }
            try {
                ContextCompat.startForegroundService(context.applicationContext, intent)
            } catch (t: Throwable) {
                Log.w(TAG, "Unable to start foreground keep-alive service", t)
            }
        }

        fun stopIfRunning(context: Context) {
            if (!isServiceRunning) return
            val intent = Intent(context.applicationContext, SshSessionForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            try {
                context.applicationContext.startService(intent)
            } catch (t: Throwable) {
                Log.w(TAG, "Unable to request keep-alive service stop", t)
            }
        }
    }
}
