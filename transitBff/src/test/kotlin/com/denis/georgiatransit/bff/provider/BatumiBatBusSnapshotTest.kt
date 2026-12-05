package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.provider.batumi.FixtureRoute
import com.denis.georgiatransit.bff.provider.batumi.catalogJson
import com.denis.georgiatransit.bff.provider.batumi.eastLine
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BatumiBatBusSnapshotTest {
    private val now = Instant.parse("2026-12-05T10:00:00Z")
    private val catalog = BatumiThetaCatalogParser.parse(
        catalogJson(listOf(FixtureRoute("r1", eastLine("a", 41.64, 3)))),
        now,
    )

    @Test
    fun `recovery accepts a fresh clock and valid empty route data`() {
        val recordedAt = now.minusSeconds(15)
        val snapshot = BatumiAllBusesParser.parse(
            """{"data":{"r1":[]},"updatedAt":${recordedAt.toEpochMilli()}}""",
            catalog,
            now,
        )
        assertEquals(recordedAt, snapshot.requireFreshSourceTimestamp())
        assertEquals(emptyList(), snapshot.generation.vehiclesByRoute.values.single())
    }

    @Test
    fun `recovery rejects missing malformed stale and future timestamps`() {
        listOf(
            """{"data":{"r1":[]}}""",
            """{"data":{"r1":[]},"updatedAt":"${now.toEpochMilli()}"}""",
            """{"data":{"r1":[]},"updatedAt":${now.minusMillis(15_001).toEpochMilli()}}""",
            """{"data":{"r1":[]},"updatedAt":${now.plusMillis(1).toEpochMilli()}}""",
        ).forEach { body ->
            val snapshot = BatumiAllBusesParser.parse(body, catalog, now)
            assertFailsWith<ProviderFailure> { snapshot.requireFreshSourceTimestamp() }
        }
    }

    @Test
    fun `fresh timestamp cannot rescue malformed vehicle data`() {
        val invalid = """{"data":{"r1":[{"Name":"bus","Lat":51,"Lon":41.65}]},"updatedAt":${now.toEpochMilli()}}"""
        assertFailsWith<ProviderNormalizedSchemaFailure> {
            BatumiAllBusesParser.parse(invalid, catalog, now)
        }
    }
}
