package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.api.GeoPoint
import com.denis.georgiatransit.bff.config.BffConfig
import com.denis.georgiatransit.bff.planning.PlanningBudget
import com.denis.georgiatransit.bff.provider.batumi.BatumiLiveTimetableBuilder
import com.denis.georgiatransit.bff.provider.batumi.BatumiNetworkGraphBuilder
import com.denis.georgiatransit.bff.provider.batumi.FixtureRoute
import com.denis.georgiatransit.bff.provider.batumi.FixtureStop
import com.denis.georgiatransit.bff.provider.batumi.catalogJson
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking

class BatumiRoute14DirectionTest {
    private val rawRoute = "615182e95dc186cad86e0fd2"
    private val stops = requireNotNull(javaClass.getResource("/batumi/route-14-stop-chain.csv"))
        .readText().lineSequence().drop(1).filter(String::isNotBlank).map { line ->
            val (code, lat, lon, status) = line.split(',')
            FixtureStop(code, lat.toDouble(), lon.toDouble(), status.toInt())
        }.toList()
    private val catalogPayload = catalogJson(listOf(FixtureRoute(rawRoute, stops)))
    private val observed = Instant.parse("2026-12-01T12:04:14Z")
    private val catalog = BatumiThetaCatalogParser.parse(catalogPayload, observed)
    private val route = catalog.routes.single()
    private val stopId = catalog.stops.single { it.code == "1030" }.id
    // Successive public GPS positions at 16:04:14 and 16:04:24 local time on December 1.
    private val stationary = GeoPoint(41.6280366, 41.6018216)
    private val outbound = GeoPoint(41.6287383, 41.6024083)

    private fun payload(at: GeoPoint, status: Int) =
        """{"data":[{"Name":"bus","Lat":${at.latitude},"Lon":${at.longitude},"Status":$status}]}"""

    @Test
    fun `the recorded outbound movement cannot supply a boarding at 1030 even with a lagging status`() {
        val tracker = BatumiVehicleHeadings()
        val network = BatumiNetworkGraphBuilder.build(catalog, observed)
        val pattern = network.patterns.indexOfFirst { meta ->
            meta.chainIndices.any { catalog.cycle(route.id).chain[it].stop.id == stopId }
        }
        fun verify(at: GeoPoint, seconds: Long, status: Int, expected: Int?) {
            val time = observed.plusSeconds(seconds)
            val raw = BatumiThetaLiveParser.parse(payload(at, status), route, time)
            val vehicles = tracker.update(BatumiLiveGeneration(BatumiLiveSource.BATBUS, mapOf(route.id to raw), time)).vehiclesByRoute
            val bus = vehicles.getValue(route.id).single()
            if (seconds == 10L) assertEquals(32.0, assertNotNull(bus.vehicle.bearing), 0.1)
            val arrivals = estimateBatumiArrivals(catalog, route.id, listOf(bus), time).candidates
            assertEquals(listOfNotNull(expected), arrivals.filter { it.stopId == stopId }.map { it.expectedInMinutes })
            val timetable = BatumiLiveTimetableBuilder.build(network, vehicles, time, false, PlanningBudget.unbounded())
            val boardingIndex = network.patterns[pattern].chainIndices.indexOfFirst { catalog.cycle(route.id).chain[it].stop.id == stopId }
            val departures = timetable.services[pattern]?.liveTrips.orEmpty().map { it.times[boardingIndex] }
            assertEquals(expected != null, departures.any { it in time.epochSecond..timetable.liveHorizonEndEpochSecond })
            if (status == 2) assertTrue(arrivals.any { it.stopId == catalog.stops.single { s -> s.code == "1508" }.id })
        }
        verify(stationary, 0, 1, null) // A stationary fix between both directions.
        verify(outbound, 10, 1, null)
        verify(outbound, 20, 2, null) // Once status agrees, the same vehicle serves other stops.
        verify(outbound, 30, 1, null)
        verify(stationary, 40, 1, 6) // Reverse the two samples: a real approach still gives six minutes.
    }

    @Test
    fun `observed movement serves later stops on this pass without promising another lap on a short line`() {
        // Use the actual two sides of the street with a shortened cycle inside the 45-minute horizon.
        val shortRoute = FixtureRoute(rawRoute, stops.filter { it.rawId in setOf("1025", "1027", "1029", "1031", "1030", "1028", "1026", "1024", "1508") })
        val shortCatalog = BatumiThetaCatalogParser.parse(catalogJson(listOf(shortRoute)), observed)
        val tracked = BatumiVehicleHeadings()
        fun advance(point: GeoPoint, seconds: Long): BatumiLiveGeneration {
            val time = observed.plusSeconds(seconds)
            val items = BatumiThetaLiveParser.parse(payload(point, 2), route, time)
            return tracked.update(BatumiLiveGeneration(BatumiLiveSource.BATBUS, mapOf(route.id to items), time))
        }
        advance(outbound, 0)
        val generation = advance(GeoPoint(41.629, 41.6024266), 10)
        val arrivals = estimateBatumiArrivals(shortCatalog, route.id, generation.vehiclesByRoute.getValue(route.id), generation.observedAt)
        val codes = arrivals.candidates.map { a -> shortCatalog.stops.single { it.id == a.stopId }.code }
        assertTrue("1508" in codes)
        assertTrue("1030" !in codes)
    }

    @Test
    fun `stop board drops the previously published six minutes on the first contrary movement`() = runBlocking {
        var now = observed
        var position = outbound
        val client = object : BatumiThetaCatalogClient {
            override suspend fun getDbData() = catalogPayload
            override suspend fun getBusLocsOnRoute(rawRouteId: String) = payload(position, 1)
            override fun close() = Unit
        }
        val clock = object : Clock() {
            override fun instant() = now
            override fun getZone() = ZoneOffset.UTC
            override fun withZone(zone: java.time.ZoneId) = fixed(now, zone)
        }
        val activation = BffConfig.fromEnvironment(mapOf(
            "BATUMI_THETA_ENABLED" to "true",
            "BATUMI_THETA_OPERATOR_ACKNOWLEDGEMENT" to "I_APPROVE_THETA_PRODUCTION_USE",
        )).batumiTheta
        BatumiThetaTransitProviderAdapter(activation, client, clock).use { adapter ->
            adapter.vehicles(route.id, null)
            now = now.plusSeconds(10)
            position = stationary
            assertEquals(6, adapter.arrivals(stopId, 30, "ru").items.single().expectedInMinutes)
            now = now.plusSeconds(10)
            position = outbound
            assertTrue(adapter.arrivals(stopId, 30, "ru").items.isEmpty())
            assertEquals(outbound, adapter.vehicles(route.id, null).items.single().position)
        }
    }
}
