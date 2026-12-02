package com.denis.georgiatransit.shared.data.analytics

import io.ktor.http.Url
import io.ktor.http.parseQueryString
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.readText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull

class AndroidInstallSourceTest {
    @Test
    fun landingButtonTagsTheProductionListingAndItsInstallReferrer() {
        val root = generateSequence(Path.of("").toAbsolutePath()) { it.parent }
            .first { Files.isRegularFile(it.resolve("landing/index.html")) }
        val html = root.resolve("landing/index.html").readText()
        val playLink = Regex("""https://play\.google\.com/store/apps/details\?[^"]+""")
        val href = assertNotNull(playLink.find(html)).value.replace("&amp;", "&")
        val listing = Url(href)
        val appConfig = root.resolve("androidApp/build.gradle.kts").readText()
        val productionId = appConfig.substringAfter("defaultConfig {").substringAfter("applicationId = \"").substringBefore('"')
        assertEquals(productionId, listing.parameters["id"])
        val referrer = assertNotNull(listing.parameters["referrer"])
        val campaign = parseQueryString(referrer)
        assertEquals("android_install", campaign["utm_campaign"])
        for (key in listOf("utm_source", "utm_campaign")) {
            assertEquals(campaign[key], listing.parameters[key])
        }
        assertEquals(AndroidInstallSource.Website, AndroidInstallSource.fromPlayReferrer(referrer))
    }

    @Test
    fun distinguishesOrganicAndUnknownWithoutExposingRawReferrers() {
        assertEquals(
            AndroidInstallSource.GooglePlayOrganic,
            AndroidInstallSource.fromPlayReferrer("utm_medium=organic&utm_source=google-play"),
        )
        val unknownReferrers = listOf(
            null,
            "",
            "utm_source=google&utm_medium=organic",
            "utm_source=(not%20set)",
            "utm_source=geotransit_website&utm_medium=cpc",
            "utm_source=%ZZ&utm_medium=organic",
            "utm_source=geotransit_website&utm_source=other&utm_medium=referral",
        )
        for (referrer in unknownReferrers) {
            assertEquals(AndroidInstallSource.Unknown, AndroidInstallSource.fromPlayReferrer(referrer))
        }
        val source = AndroidInstallSource.fromPlayReferrer("utm_source=geotransit_website&utm_medium=referral&term=private")
        val event = source.event("device", 1000L)
        assertEquals("android_install_attributed", event.name)
        assertEquals(mapOf("install_source" to "website"), event.properties)
        assertEquals(mapOf("client" to "android", "install_source" to "website"), event.userProperties)
        assertEquals(1000L, event.timestamp)
        assertEquals(event.insertId, source.event("device", 2000L).insertId)
        assertNotEquals(event.insertId, source.event("another-device", 1000L).insertId)
    }
}
