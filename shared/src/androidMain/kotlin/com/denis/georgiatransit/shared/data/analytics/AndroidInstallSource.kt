package com.denis.georgiatransit.shared.data.analytics

import com.denis.georgiatransit.shared.domain.analytics.NativeAnalyticsEvent
import com.denis.georgiatransit.shared.domain.analytics.schema.AnalyticsCatalog as Catalog
import io.ktor.http.URLDecodeException
import io.ktor.http.parseQueryString

enum class AndroidInstallSource(private val wireName: String) {
    Website("website"),
    GooglePlayOrganic("google_play_organic"),
    Unknown("unknown");

    fun event(deviceId: String, firstOpenTime: Long) = NativeAnalyticsEvent(
        name = Catalog.AndroidInstallAttributed,
        properties = mapOf(Catalog.InstallSource to wireName),
        userProperties = mapOf(Catalog.Client to Catalog.Android, Catalog.InstallSource to wireName),
        timestamp = firstOpenTime,
        insertId = "${Catalog.AndroidInstallAttributed}:$deviceId",
    )

    companion object {
        fun fromPlayReferrer(referrer: String?): AndroidInstallSource {
            val parameters = try {
                parseQueryString(referrer.orEmpty())
            } catch (_: URLDecodeException) {
                return Unknown
            }
            val source = parameters.getAll("utm_source")?.singleOrNull()
            val medium = parameters.getAll("utm_medium")?.singleOrNull()
            return when {
                source == "geotransit_website" && medium == "referral" -> Website
                source == "google-play" && medium == "organic" -> GooglePlayOrganic
                else -> Unknown
            }
        }
    }
}
