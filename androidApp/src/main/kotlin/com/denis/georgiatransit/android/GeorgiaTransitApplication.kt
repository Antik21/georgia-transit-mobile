package com.denis.georgiatransit.android

import android.app.Application
import com.denis.georgiatransit.shared.app.NativeAmplitudeConfiguration
import com.denis.georgiatransit.shared.data.cache.AndroidTransitCacheStore
import com.denis.georgiatransit.shared.data.config.AndroidRuntimeBootstrapConfigurationSource
import com.denis.georgiatransit.shared.data.config.BffEndpointConfiguration
import com.denis.georgiatransit.shared.data.persistence.AndroidSelectedCityStore
import com.denis.georgiatransit.shared.di.initGeorgiaTransitKoin
import com.denis.georgiatransit.shared.domain.analytics.AnalyticsClient
import com.denis.georgiatransit.shared.domain.analytics.loadAnalyticsDeviceId

open class GeorgiaTransitApplication : Application() {
    /** Each enabled environment variant supplies its reviewed BFF endpoint. */
    protected open val bffEndpointConfiguration: BffEndpointConfiguration? = null
    override fun onCreate() {
        super.onCreate()
        val analytics = getSharedPreferences("product_analytics", MODE_PRIVATE)
        val deviceId = loadAnalyticsDeviceId(
            { analytics.getString("device_id", null) },
            { newId ->
                analytics.edit()
                    .putString("device_id", newId)
                    .putLong(PendingInstallFirstOpen, System.currentTimeMillis())
                    .apply()
            },
        )
        val amplitudeKey = if (BuildConfig.DEBUG) {
            BuildConfig.SANDBOX_AMPLITUDE_API_KEY
        } else {
            NativeAmplitudeConfiguration.ProductionApiKey
        }
        val sink = amplitudeKey.takeIf(String::isNotBlank)?.let { AmplitudeProductAnalytics(this, it, deviceId) }
        initGeorgiaTransitKoin(
            selectedCityStore = AndroidSelectedCityStore(this),
            runtimeConfigurationSource = AndroidRuntimeBootstrapConfigurationSource(),
            transitCacheStore = AndroidTransitCacheStore(this),
            bffEndpointConfiguration = bffEndpointConfiguration,
            appTelemetry = FirebaseAppTelemetry(this),
            analyticsClient = AnalyticsClient.Android,
            analyticsDeviceId = deviceId,
            nativeAnalytics = sink,
        )
        if (sink != null) reportPendingInstall(this, analytics, deviceId, sink)
    }
}
