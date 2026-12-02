package com.denis.georgiatransit.android

import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.RemoteException
import com.android.installreferrer.api.InstallReferrerClient
import com.android.installreferrer.api.InstallReferrerClient.InstallReferrerResponse
import com.android.installreferrer.api.InstallReferrerStateListener
import com.denis.georgiatransit.shared.data.analytics.AndroidInstallSource
import com.denis.georgiatransit.shared.domain.analytics.NativeAnalyticsSink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

internal const val PendingInstallFirstOpen = "pending_install_first_open_ms"
private const val FailedAttempts = "install_referrer_failed_attempts"

internal fun reportPendingInstall(
    context: Context,
    preferences: SharedPreferences,
    deviceId: String,
    sink: NativeAnalyticsSink,
) {
    val firstOpen = preferences.getLong(PendingInstallFirstOpen, 0L)
    if (firstOpen == 0L) return
    CoroutineScope(Dispatchers.IO).launch {
        val source = try {
            readInstallSource(context)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: SecurityException) {
            AndroidInstallSource.Unknown
        } catch (_: PackageManager.NameNotFoundException) {
            AndroidInstallSource.Unknown
        } catch (_: RemoteException) {
            null
        } catch (_: IllegalStateException) {
            null
        }
        val failures = preferences.getInt(FailedAttempts, 0)
        if (source == null && failures < 2) {
            preferences.edit().putInt(FailedAttempts, failures + 1).apply()
            return@launch
        }
        sink.send((source ?: AndroidInstallSource.Unknown).event(deviceId, firstOpen))
        preferences.edit().remove(PendingInstallFirstOpen).remove(FailedAttempts).apply()
    }
}

/** A null result leaves the lookup pending for the next process start. */
private suspend fun readInstallSource(context: Context): AndroidInstallSource? {
    val installer = context.packageManager.getInstallSourceInfo(context.packageName).installingPackageName
    if (installer != "com.android.vending") return AndroidInstallSource.Unknown

    val client = InstallReferrerClient.newBuilder(context).build()
    val connection = CompletableDeferred<Int>()
    return try {
        client.startConnection(object : InstallReferrerStateListener {
            override fun onInstallReferrerSetupFinished(responseCode: Int) {
                connection.complete(responseCode)
            }

            override fun onInstallReferrerServiceDisconnected() {
                connection.complete(InstallReferrerResponse.SERVICE_DISCONNECTED)
            }
        })
        when (withTimeoutOrNull(10_000L) { connection.await() }) {
            InstallReferrerResponse.OK -> AndroidInstallSource.fromPlayReferrer(client.installReferrer.installReferrer)
            InstallReferrerResponse.FEATURE_NOT_SUPPORTED -> AndroidInstallSource.Unknown
            else -> null
        }
    } finally {
        // The Play client can retain an unbound ServiceConnection after a failed bind.
        try {
            client.endConnection()
        } catch (_: IllegalArgumentException) {
            // Nothing to unbind.
        }
    }
}
