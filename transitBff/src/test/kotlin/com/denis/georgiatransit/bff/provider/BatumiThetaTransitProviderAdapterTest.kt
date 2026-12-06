package com.denis.georgiatransit.bff.provider

import java.time.Instant
import java.time.Clock
import java.time.ZoneId
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import com.denis.georgiatransit.bff.config.BffConfig
import com.denis.georgiatransit.bff.api.ArrivalSource
import com.denis.georgiatransit.bff.api.CityReadiness
import com.denis.georgiatransit.bff.api.CitySource
import com.denis.georgiatransit.bff.observability.TelemetryCapability
import com.denis.georgiatransit.bff.service.TransitService
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertNull
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class BatumiThetaTransitProviderAdapterTest {
    @Test
    fun `parser accepts data wrapper numeric strings and produces normalized catalog`() {
        val catalog = BatumiThetaCatalogParser.parse(fixture(wrapped = true), Instant.parse("2026-09-10T00:00:00Z"))
        assertEquals(1, catalog.routes.size)
        assertEquals("12", catalog.routes.single().shortName)
        assertEquals(2, catalog.stops.size)
        assertEquals(2, catalog.stopsFor(catalog.routes.single().id).size)
        assertTrue(catalog.shapes.getValue(catalog.routes.single().id).value.isNotBlank())
        assertTrue(catalog.routes.single().id.startsWith("batumi:theta:route:"))
    }

    @Test
    fun `reviewed stop name is shared by nearby and route stops and guarded by code and position`() {
        val providerId = "615181c3384bd31f651a6811"
        val stopId = "batumi:theta:stop:NjE1MTgxYzMzODRiZDMxZjY1MWE2ODEx"
        val observed = fixture(wrapped = true).replace(
            """"BusStopIdGeoGps":"s1","BusStopNumber":"A","BusStopNameGeoGps":"One","Lat":"41.64","Lon":41.65""",
            """"BusStopIdGeoGps":"$providerId","BusStopNumber":"1047","BusStopNameGeoGps":"1047 ცირკი","Lat":"41.649527","Lon":41.636728""",
        )
        val catalog = BatumiThetaCatalogParser.parse(observed, Instant.EPOCH)
        val stop = catalog.stops.single { it.id == stopId }
        assertEquals(stop, catalog.stopsFor(catalog.routes.single().id).first())
        assertEquals("Цирк", stop.name.ru)
        assertEquals("ცირკი", stop.name.ka)
        assertEquals("السيرك", stop.name.ar)

        for (variant in listOf(
            observed.replace(""""BusStopNumber":"1047"""", """"BusStopNumber":"5000""""),
            observed.replace("41.649527", "41.651527"),
        )) {
            val renamed = BatumiThetaCatalogParser.parse(variant, Instant.EPOCH).stops.single { it.id == stopId }
            assertEquals("1047 ცირკი", renamed.name.ru)
            assertEquals(null, renamed.name.ar)
        }
    }

    @Test
    fun `parser accepts root legacy aliases and rejects broken cross references`() {
        assertEquals(1, BatumiThetaCatalogParser.parse(fixture(wrapped = false), Instant.EPOCH).routes.size)
        assertFailsWith<ProviderNormalizedSchemaFailure> {
            BatumiThetaCatalogParser.parse(fixture(wrapped = true).replace("\"r1\":{\"Order\":2}", "\"missing\":{\"Order\":2}"), Instant.EPOCH)
        }
        assertFailsWith<ProviderNormalizedSchemaFailure> {
            BatumiThetaCatalogParser.parse(fixture(wrapped = true).replace("41.64", "51.64"), Instant.EPOCH)
        }
    }

    @Test
    fun `parser accepts current keyed Theta objects and coordinate aliases`() {
        val payload = """{"data":{"routesNames":{"r1":{"RouteIdGeoGps":"r1","RouteNameEN":"12","RouteNameKA":"12","RouteSortOrder":1}},"busStops":{"s1":{"BusStopIdGeoGps":"s1","BusStopNumber":"A","BusStopNameEN":"One","BusStopNameKA":"ერთი","BusStopLatitude":41.64,"BusStopLongitude":41.65,"routes":{"r1":{"Status":1,"Order":1}}},"s2":{"BusStopIdGeoGps":"s2","BusStopNumber":"B","BusStopNameEN":"Two","BusStopNameKA":"ორი","BusStopLatitude":41.641,"BusStopLongitude":41.651,"routes":{"r1":{"Status":1,"Order":2}}}},"routeCoordinatesGrouped":{"r1":[{"lat":41.64,"lon":41.65},{"lat":41.641,"lon":41.651}]}}}"""
        val catalog = BatumiThetaCatalogParser.parse(payload, Instant.EPOCH)
        assertEquals("12", catalog.routes.single().shortName)
        assertEquals("One", catalog.stopsFor(catalog.routes.single().id).first().name.en)
    }

    @Test
    fun `keyed collection keys are safe identifier fallbacks`() {
        val payload = """{"data":{"routesNames":{"r1":{"RouteNameEN":"12","RouteNameKA":"12"}},"busStops":{"s1":{"BusStopNumber":"A","BusStopNameEN":"One","BusStopNameKA":"ერთი","BusStopLatitude":41.64,"BusStopLongitude":41.65,"routes":{"r1":{"Order":1}}},"s2":{"BusStopNumber":"B","BusStopNameEN":"Two","BusStopNameKA":"ორი","BusStopLatitude":41.641,"BusStopLongitude":41.651,"routes":{"r1":{"Order":2}}}},"routeCoordinatesGrouped":{"r1":[{"lat":41.64,"lon":41.65},{"lat":41.641,"lon":41.651}]}}}"""
        val catalog = BatumiThetaCatalogParser.parse(payload, Instant.EPOCH)
        assertEquals(1, catalog.routes.size)
        assertEquals(2, catalog.stops.size)
    }

    @Test
    fun `adapter reuses one validated catalog snapshot within refresh TTL`() = runBlocking {
        val client = FakeCatalogClient(fixture(true))
        BatumiThetaTransitProviderAdapter(
            activation = BffConfig.fromEnvironment(
                mapOf(
                    "BATUMI_THETA_ENABLED" to "true",
                    "BATUMI_THETA_OPERATOR_ACKNOWLEDGEMENT" to "I_APPROVE_THETA_PRODUCTION_USE",
                ),
            ).batumiTheta,
            client = client,
        ).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            adapter.stopDirectory("en")
            adapter.shape(route.id, route.directions.single().id)
        }
        assertEquals(1, client.calls)
    }

    @Test
    fun `concurrent failed refresh shares one generation then serves LKG during cooldown`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true)).apply { failAfterFirst = true }
        val adapter = BatumiThetaTransitProviderAdapter(activation(), client, clock)
        adapter.routes("en", "bus") // initial valid snapshot
        clock.advanceSeconds(601)
        coroutineScope { List(8) { async { adapter.routes("en", "bus") } }.awaitAll() }
        adapter.stopDirectory("en")
        assertEquals(2, client.calls, "one initial fetch plus one failed refresh generation")
        adapter.close()
    }

    @Test
    fun `live parser accepts root data object numeric values and null empty`() {
        val route = BatumiThetaCatalogParser.parse(fixture(true), Instant.EPOCH).routes.single()
        val item = """{"Name":"internal-1","Lat":"41.6400","Lon":41.6500,"Status":1}"""
        assertEquals(1, BatumiThetaLiveParser.parse("{\"data\":[$item]}", route, Instant.EPOCH).size)
        assertEquals(1, BatumiThetaLiveParser.parse("{\"data\":$item}", route, Instant.EPOCH).size)
        assertEquals(0, BatumiThetaLiveParser.parse("{\"data\":null}", route, Instant.EPOCH).size)
        assertFailsWith<ProviderNormalizedSchemaFailure> {
            BatumiThetaLiveParser.parse("{\"data\":[{\"Name\":\"x\",\"Lat\":51,\"Lon\":41.65}]}", route, Instant.EPOCH)
        }
    }

    @Test
    fun `bulk live parser maps all known routes and ignores an unknown route`() {
        val observedAt = Instant.parse("2026-09-10T00:00:00Z")
        val catalog = BatumiThetaCatalogParser.parse(fixture(true), observedAt)
        val payload =
            """{"data":{"r1":[{"Name":"private","Lat":41.64,"Lon":41.65}],"new-route":[]},"updatedAt":1}"""
        val parsed = BatumiAllBusesParser.parse(payload, catalog, observedAt).generation.vehiclesByRoute
        assertEquals(1, parsed.size)
        assertEquals(1, parsed.getValue(catalog.routes.single().id).size)
        assertTrue(!parsed.getValue(catalog.routes.single().id).single().vehicle.id.contains("private"))
    }

    @Test
    fun `catalog and live parsers preserve status and status order`() {
        val observedAt = Instant.parse("2026-09-10T00:00:00Z")
        val catalog = BatumiThetaCatalogParser.parse(route10Fixture(), observedAt)
        val route = catalog.routes.single()
        assertEquals(listOf(1, 1, 1, 2, 2, 2), catalog.cycle(route.id).chain.map { it.status })
        assertEquals(listOf("A", "B", "C", "D", "E", "F"), catalog.stopsFor(route.id).map { it.code })

        val live = BatumiThetaLiveParser.parse(
            """{"data":[{"Name":"bus","Lat":41.64,"Lon":41.64,"Status":2}]}""",
            route,
            observedAt,
        )
        assertEquals(2, live.single().status)
    }

    @Test
    fun `ETA adds forty seconds per intermediate stop before rounding`() {
        assertEquals(300.0, stopChainSeconds(distance = 1500.0, metersPerSecond = 5.0, dwellStops = 0))
        assertEquals(420.0, stopChainSeconds(distance = 1500.0, metersPerSecond = 5.0, dwellStops = 3))
    }

    @Test
    fun `route 10 next stop is immediate stopped bus is retained and intermediate dwell is included`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(route10Fixture())
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val stops = adapter.stopDirectory("en").associateBy { it.code }

            client.livePayload = """{"data":[{"Name":"route-10","Lat":41.64,"Lon":41.64,"Status":1}]}"""
            val nextStopArrival = adapter.arrivals(stops.getValue("B").id, 5, "en").items.single()
            assertEquals(1, nextStopArrival.expectedInMinutes)
            assertTrue(nextStopArrival.vehicleId?.startsWith("batumi:theta:vehicle:") == true)

            clock.advanceSeconds(5)
            client.livePayload = """{"data":[{"Name":"route-10","Lat":41.64,"Lon":41.64179,"Status":1}]}"""
            assertEquals(1, adapter.arrivals(stops.getValue("A").id, 5, "en").items.single().expectedInMinutes)

            clock.advanceSeconds(5)
            client.livePayload = """{"data":[{"Name":"route-10","Lat":41.64,"Lon":41.64182,"Status":1}]}"""
            assertTrue(adapter.arrivals(stops.getValue("A").id, 5, "en").items.single().expectedInMinutes!! > 1)

            clock.advanceSeconds(5)
            client.livePayload = """{"data":[{"Name":"route-10","Lat":41.64,"Lon":41.64,"Status":1}]}"""
            assertEquals(2, adapter.arrivals(stops.getValue("C").id, 5, "en").items.single().expectedInMinutes)
            assertEquals(route.id, adapter.arrivals(stops.getValue("C").id, 5, "en").items.single().routeId)

            clock.advanceSeconds(5)
            client.livePayload = """{"data":[{"Name":"route-10","Lat":41.641,"Lon":41.6484,"Status":2}]}"""
            assertEquals(1, adapter.arrivals(stops.getValue("E").id, 5, "en").items.single().expectedInMinutes)

            val cycle = BatumiThetaCatalogParser.parse(route10Fixture(), clock.instant()).cycle(route.id)
            val fromLastStop = cycle.chain.single { it.stop.code == "F" }.cumulativeMeters
            val wrappedTarget = forwardDistanceForTest(cycle, fromLastStop, "B")
            assertEquals(1, cycle.stopsBefore(fromLastStop, wrappedTarget))
        }
    }

    @Test
    fun `ETA workload has a hard preallocation budget`() {
        validateEtaWorkload(listOf(100 to 1_000))
        assertFailsWith<ProviderNormalizedSchemaFailure> {
            validateEtaWorkload(listOf(100 to 1_000, 1 to 1))
        }
    }

    @Test
    fun `live route is catalog prevalidated cached and stale LKG is marked`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true)).apply {
            livePayload = """{"data":[{"Name":"internal-1","Lat":41.6400,"Lon":41.6500,"Status":1}]}"""
        }
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val fresh = adapter.vehicles(route.id, null)
            assertEquals(1, fresh.items.size)
            assertEquals(60, fresh.maxAgeSeconds, "a marker must remain valid between eight-second client polls")
            assertEquals(1, adapter.vehicles(route.id, null).items.size)
            assertEquals(1, client.liveCalls)
            clock.advanceSeconds(5); client.liveFailure = true
            val stale = adapter.vehicles(route.id, null)
            assertTrue(stale.stale)
            assertEquals(60, stale.maxAgeSeconds)
            clock.advanceSeconds(61)
            assertFailsWith<ProviderUnavailable> { adapter.vehicles(route.id, null) }
        }
        Unit
    }

    @Test
    fun `live observation time is the BFF receipt instant`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = object : BatumiThetaCatalogClient {
            override suspend fun getDbData(): String = fixture(true)
            override suspend fun getBusLocsOnRoute(rawRouteId: String): String {
                clock.advanceSeconds(3)
                return """{"data":[{"Name":"private","Lat":41.64,"Lon":41.65}]}"""
            }
            override fun close() = Unit
        }
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val page = adapter.vehicles(route.id, null)
            assertEquals(Instant.parse("2026-09-10T00:00:03Z"), page.observedAt)
            assertEquals("2026-09-10T00:00:03Z", page.items.single().observedAt)
        }
    }

    @Test
    fun `BFF service exposes only normalized Batumi live vehicle capability`() = runBlocking {
        val client = FakeCatalogClient(fixture(true)).apply {
            livePayload = """{"data":[{"Name":"internal-only","Lat":41.64,"Lon":41.65}]}"""
        }
        BatumiThetaTransitProviderAdapter(activation(), client).use { adapter ->
            TransitService(ProviderRegistry(listOf(adapter)), 60, 60, 15).use { service ->
                val route = service.routes("batumi", "en", "bus").single()
                val page = service.vehicles("batumi", route.id, null)
                assertTrue(adapter.city.capabilities.vehiclePositions)
                assertEquals(CityReadiness.PRODUCTION_READY, adapter.city.availability.readiness)
                assertEquals(CitySource.REVIEWED_ADAPTER, adapter.city.availability.source)
                assertEquals(1, page.items.size)
                assertTrue(!page.items.single().id.contains("internal-only"))
            }
        }
    }

    @Test
    fun `concurrent live callers coalesce one per route fetch`() = runBlocking {
        val client = FakeCatalogClient(fixture(true)).apply {
            liveDelayMillis = 20
            livePayload = """{"data":null}"""
        }
        BatumiThetaTransitProviderAdapter(activation(), client).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            coroutineScope { List(8) { async { adapter.vehicles(route.id, null) } }.awaitAll() }
            assertEquals(1, client.liveCalls)
        }
    }

    @Test
    fun `arrival estimate requires consistent fresh movement and never presents vehicle Name`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true))
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val stop = adapter.stopDirectory("en").single { it.code == "B" }
            fun live(lat: Double, lon: Double) { client.livePayload = """{"data":[{"Name":"not-a-fleet-number","Lat":$lat,"Lon":$lon,"Status":1}]}""" }
            live(41.6400, 41.6500); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5); live(41.6403, 41.6503); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5); live(41.6406, 41.6506); adapter.vehicles(route.id, null)
            val arrivals = adapter.arrivals(stop.id, 5, "en")
            assertEquals(ArrivalSource.CLIENT_ESTIMATE, arrivals.source)
            assertEquals(1, arrivals.items.size)
            assertEquals(route.id, arrivals.items.single().routeId)
            assertTrue(arrivals.items.single().expectedInMinutes != null)
            assertEquals(null, arrivals.items.single().tripId)
        }
    }

    @Test
    fun `arrivals retain every approaching vehicle for the same route`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true))
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val stop = adapter.stopDirectory("en").single { it.code == "B" }
            fun live(aLat: Double, aLon: Double, bLat: Double, bLon: Double) {
                client.livePayload =
                    """{"data":[{"Name":"a","Lat":$aLat,"Lon":$aLon},{"Name":"b","Lat":$bLat,"Lon":$bLon}]}"""
            }
            live(41.6400, 41.6500, 41.6401, 41.6501); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5)
            live(41.6403, 41.6503, 41.6404, 41.6504); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5)
            live(41.6406, 41.6506, 41.6407, 41.6507); adapter.vehicles(route.id, null)

            val arrivals = adapter.arrivals(stop.id, 5, "en")

            assertEquals(2, arrivals.items.size)
            assertTrue(arrivals.items.all { it.routeId == route.id && it.expectedInMinutes != null })
        }
    }

    @Test
    fun `route board worker publishes one snapshot covering future route stops`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true))
        BatumiThetaTransitProviderAdapter(
            activation = activation(),
            client = client,
            clock = clock,
            routeWorkerPollInterval = java.time.Duration.ofMillis(10),
            routeWorkerIdleTimeout = java.time.Duration.ofSeconds(1),
        ).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            fun live(lat: Double, lon: Double) {
                client.livePayload = """{"data":[{"Name":"route-worker","Lat":$lat,"Lon":$lon}]}"""
            }

            live(41.6400, 41.6500)
            assertTrue(adapter.routeArrivals(route.id, 2, "en").items.isNotEmpty())
            clock.advanceSeconds(5)
            live(41.6403, 41.6503)
            adapter.vehicles(route.id, null)
            clock.advanceSeconds(5)
            live(41.6406, 41.6506)
            adapter.vehicles(route.id, null)

            delay(35)
            val board = adapter.routeArrivals(route.id, 2, "en")
            assertTrue("B" in board.items.map { item ->
                adapter.stopDirectory("en").single { it.id == item.stopId }.code
            }.toSet())
            assertTrue(board.items.all { it.routeId == route.id && it.source == ArrivalSource.CLIENT_ESTIMATE })
        }
    }

    @Test
    fun `global feed polls without users and serves every endpoint without route fetches`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val routeClient = FakeCatalogClient(fixture(true))
        val globalClient = FakeAllBusesClient {
            val coordinate = 41.6400 + it * 0.0003
            clock.advanceSeconds(5)
            """{"data":{"r1":[{"Name":"global","Lat":$coordinate,"Lon":${coordinate + 0.01}}]}}"""
        }
        BatumiThetaTransitProviderAdapter(
            activation = activation(),
            client = routeClient,
            clock = clock,
            allBusesClient = globalClient,
            cityFeedPollInterval = java.time.Duration.ofMillis(50),
        ).use { adapter ->
            adapter.startGlobalFeed { true }
            while (globalClient.calls < 3) delay(2)
            val route = adapter.routes("en", "bus").single()
            val vehicles = adapter.vehicles(route.id, null)
            val board = adapter.routeArrivals(route.id, 2, "en")
            val stop = adapter.stopDirectory("en").single { it.code == "B" }
            val stopBoard = adapter.arrivals(stop.id, 2, "en")

            assertEquals(1, vehicles.items.size)
            assertTrue(board.items.isNotEmpty())
            assertEquals(
                board.items.filter { it.stopId == stop.id }.map { it.vehicleId to it.expectedInMinutes },
                stopBoard.items.map { it.vehicleId to it.expectedInMinutes },
            )
            assertEquals(0, routeClient.liveCalls)
        }
    }

    @Test
    fun `global feed makes no upstream calls while runtime capabilities disable it`() = runBlocking {
        val enabled = AtomicBoolean(false)
        val globalClient = FakeAllBusesClient { """{"data":{"r1":[]}}""" }
        BatumiThetaTransitProviderAdapter(
            activation = activation(),
            client = FakeCatalogClient(fixture(true)),
            allBusesClient = globalClient,
            cityFeedPollInterval = java.time.Duration.ofMillis(10),
        ).use { adapter ->
            adapter.startGlobalFeed(enabled = enabled::get)
            delay(35)
            assertEquals(0, globalClient.calls)

            val route = adapter.routes("en", "bus").single()
            enabled.set(true)
            val vehicles = adapter.vehicles(route.id, null)

            assertTrue(vehicles.items.isEmpty())
            assertTrue(globalClient.calls > 0)
        }
    }

    @Test
    fun `invalid primary cannot latch the city but malformed fallback is reported for both capabilities`() = runBlocking {
        val enabled = AtomicBoolean(true)
        val vehicleSchemaFailures = AtomicInteger()
        val arrivalSchemaFailures = AtomicInteger()
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val globalClient = FakeAllBusesClient { "{not-json" }
        BatumiThetaTransitProviderAdapter(
            activation = activation(),
            client = FakeCatalogClient(fixture(true)).also { it.livePayload = "{not-json" },
            clock = clock,
            allBusesClient = globalClient,
            cityFeedPollInterval = java.time.Duration.ofMillis(10),
        ).use { adapter ->
            adapter.startGlobalFeed(
                enabled = enabled::get,
                onSchemaFailure = { capability ->
                    when (capability) {
                        TelemetryCapability.VEHICLE_POSITIONS -> {
                            vehicleSchemaFailures.incrementAndGet()
                        }
                        TelemetryCapability.ARRIVALS -> {
                            arrivalSchemaFailures.incrementAndGet()
                        }
                        else -> error("Unexpected global-feed capability $capability")
                    }
                    if (vehicleSchemaFailures.get() == 1 && arrivalSchemaFailures.get() == 1) enabled.set(false)
                    false
                },
            )
            kotlinx.coroutines.withTimeout(2_000) { while (globalClient.calls < 3) delay(2) }
            assertEquals(0, vehicleSchemaFailures.get())
            assertEquals(0, arrivalSchemaFailures.get())
            clock.advanceSeconds(180)
            kotlinx.coroutines.withTimeout(2_000) { while (enabled.get()) delay(2) }

            assertEquals(1, vehicleSchemaFailures.get())
            assertEquals(1, arrivalSchemaFailures.get())
        }
    }

    @Test
    fun `global feed retains an arrival for one missing vehicle snapshot`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val globalClient = FakeAllBusesClient { generation ->
            clock.advanceSeconds(5)
            if (generation == 0) {
                """{"data":{"64901c96e25b40c6e2150b34":[{"Name":"global","Lat":41.64,"Lon":41.64,"Status":1}]}}"""
            } else {
                """{"data":{"64901c96e25b40c6e2150b34":[]}}"""
            }
        }
        BatumiThetaTransitProviderAdapter(
            activation = activation(),
            client = FakeCatalogClient(route10Fixture()),
            clock = clock,
            allBusesClient = globalClient,
            cityFeedPollInterval = java.time.Duration.ofMillis(150),
        ).use { adapter ->
            adapter.startGlobalFeed { true }
            while (globalClient.calls < 1) delay(2)
            val route = adapter.routes("en", "bus").single()
            assertTrue(adapter.routeArrivals(route.id, 2, "en").items.isNotEmpty())

            while (globalClient.calls < 2) delay(2)
            delay(20)
            assertTrue(adapter.routeArrivals(route.id, 2, "en").items.isNotEmpty())

            while (globalClient.calls < 3) delay(2)
            delay(20)
            assertTrue(adapter.routeArrivals(route.id, 2, "en").items.isEmpty())
        }
    }

    @Test
    fun `arrival candidate survives one missing live snapshot then is removed`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(fixture(true))
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            val stop = adapter.stopDirectory("en").single { it.code == "B" }
            fun live(lat: Double, lon: Double) {
                client.livePayload = """{"data":[{"Name":"same-vehicle","Lat":$lat,"Lon":$lon}]}"""
            }
            live(41.6400, 41.6500); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5)
            live(41.6403, 41.6503); adapter.vehicles(route.id, null)
            clock.advanceSeconds(5)
            live(41.6406, 41.6506); adapter.vehicles(route.id, null)
            assertEquals(1, adapter.arrivals(stop.id, 5, "en").items.size)

            clock.advanceSeconds(5)
            client.livePayload = """{"data":null}"""
            assertEquals(1, adapter.arrivals(stop.id, 5, "en").items.size)

            clock.advanceSeconds(5)
            val fallback = adapter.arrivals(stop.id, 5, "en").items.single()
            assertNull(fallback.expectedAt)
            assertEquals(14, fallback.headwayMinutes)
        }
    }

    @Test
    fun `stopped vehicle keeps ETA while stale snapshot is withheld`() = runBlocking {
        suspend fun arrive(
            points: List<Pair<Double, Double>>,
            targetCode: String,
            stale: Boolean = false,
        ): com.denis.georgiatransit.bff.provider.RealtimeArrivals {
            val client = FakeCatalogClient(fixture(true))
            val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
            return BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            points.forEach { (lat, lon) ->
                client.livePayload = """{"data":[{"Name":"private","Lat":$lat,"Lon":$lon}]}"""
                adapter.vehicles(route.id, null)
                clock.advanceSeconds(5)
            }
            if (stale) client.liveFailure = true
            adapter.arrivals(adapter.stopDirectory("en").single { it.code == targetCode }.id, 5, "en")
            }
        }
        assertEquals(1, arrive(List(3) { 41.6402 to 41.6502 }, "B").items.size)
        assertTrue(arrive(listOf(41.6400 to 41.6500, 41.6403 to 41.6503, 41.6406 to 41.6506), "B", stale = true).stale)
        Unit
    }

    @Test
    fun `loop ETA wraps once only after direction is established`() = runBlocking {
        val clock = MutableClock(Instant.parse("2026-09-10T00:00:00Z"))
        val client = FakeCatalogClient(loopFixture())
        BatumiThetaTransitProviderAdapter(activation(), client, clock).use { adapter ->
            val route = adapter.routes("en", "bus").single()
            listOf(41.6400 to 41.6501, 41.6400 to 41.6505, 41.6401 to 41.6510).forEachIndexed { index, (lat, lon) ->
                client.livePayload = """{"data":[{"Name":"private","Lat":$lat,"Lon":$lon}]}"""
                adapter.vehicles(route.id, null)
                if (index < 2) clock.advanceSeconds(5)
            }
            assertEquals(1, adapter.arrivals(adapter.stopDirectory("en").single { it.code == "A" }.id, 5, "en").items.size)
        }
    }

    private fun fixture(wrapped: Boolean): String {
        val json = """{"routesNames":[{"RouteIdGeoGps":"r1","RouteNameGeoGps":"12","RouteNameGeoGpsKA":"12","RouteSortOrder":"1"}],"busStops":[{"BusStopIdGeoGps":"s1","BusStopNumber":"A","BusStopNameGeoGps":"One","Lat":"41.64","Lon":41.65,"routes":{"r1":{"Order":"1"}}},{"BusStopIdGeoGps":"s2","BusStopNumber":"B","BusStopNameGeoGps":"Two","Lat":41.641,"Lon":"41.651","routes":{"r1":{"Order":2}}}],"routeCoordinatesGrouped":{"r1":[{"lat":41.64,"lon":41.65},{"lat":"41.641","lon":"41.651"}]}}"""
        return if (wrapped) "{\"data\":$json}" else json
    }

    private fun loopFixture(): String = """{"data":{"routesNames":[{"RouteIdGeoGps":"loop","RouteNameGeoGps":"L","RouteNameGeoGpsKA":"L","RouteSortOrder":1}],"busStops":[{"BusStopIdGeoGps":"a","BusStopNumber":"A","BusStopNameGeoGps":"Start","Lat":41.64,"Lon":41.65,"routes":{"loop":{"Order":1}}},{"BusStopIdGeoGps":"b","BusStopNumber":"B","BusStopNameGeoGps":"Corner","Lat":41.64,"Lon":41.651,"routes":{"loop":{"Order":2}}}],"routeCoordinatesGrouped":{"loop":[{"lat":41.64,"lon":41.65},{"lat":41.64,"lon":41.651},{"lat":41.641,"lon":41.651},{"lat":41.64,"lon":41.65}]}}}"""

    private fun route10Fixture(): String = """{"data":{"routesNames":[{"RouteIdGeoGps":"64901c96e25b40c6e2150b34","RouteNameGeoGps":"10","RouteNameGeoGpsKA":"10","RouteSortOrder":10}],"busStops":[{"BusStopIdGeoGps":"a","BusStopNumber":"A","BusStopNameGeoGps":"A","Lat":41.64,"Lon":41.64,"routes":{"64901c96e25b40c6e2150b34":{"Status":1,"Order":1}}},{"BusStopIdGeoGps":"b","BusStopNumber":"B","BusStopNameGeoGps":"B","Lat":41.64,"Lon":41.6442,"routes":{"64901c96e25b40c6e2150b34":{"Status":1,"Order":2}}},{"BusStopIdGeoGps":"c","BusStopNumber":"C","BusStopNameGeoGps":"C","Lat":41.64,"Lon":41.6484,"routes":{"64901c96e25b40c6e2150b34":{"Status":1,"Order":3}}},{"BusStopIdGeoGps":"d","BusStopNumber":"D","BusStopNameGeoGps":"D","Lat":41.641,"Lon":41.6484,"routes":{"64901c96e25b40c6e2150b34":{"Status":2,"Order":4}}},{"BusStopIdGeoGps":"e","BusStopNumber":"E","BusStopNameGeoGps":"E","Lat":41.641,"Lon":41.6442,"routes":{"64901c96e25b40c6e2150b34":{"Status":2,"Order":5}}},{"BusStopIdGeoGps":"f","BusStopNumber":"F","BusStopNameGeoGps":"F","Lat":41.641,"Lon":41.64,"routes":{"64901c96e25b40c6e2150b34":{"Status":2,"Order":6}}}],"routeCoordinatesGrouped":{"64901c96e25b40c6e2150b34":[{"lat":41.64,"lon":41.64},{"lat":41.64,"lon":41.6484},{"lat":41.641,"lon":41.6484},{"lat":41.641,"lon":41.64},{"lat":41.64,"lon":41.64}]}}}"""

    private fun forwardDistanceForTest(cycle: RouteCycle, from: Double, targetCode: String): Double {
        val target = cycle.chain.single { it.stop.code == targetCode }.cumulativeMeters
        val direct = target - from
        return if (direct < -150.0) direct + cycle.totalMeters else direct.coerceAtLeast(0.0)
    }

    private class FakeCatalogClient(private val payload: String) : BatumiThetaCatalogClient {
        var calls = 0
        var failAfterFirst = false
        var liveCalls = 0
        var liveFailure = false
        var liveDelayMillis = 0L
        var livePayload = "{\"data\":null}"
        override suspend fun getDbData(): String {
            calls += 1
            if (failAfterFirst && calls > 1) { delay(20); throw ProviderUnavailable("test") }
            return payload
        }
        override suspend fun getBusLocsOnRoute(rawRouteId: String): String {
            liveCalls += 1
            if (liveDelayMillis > 0) delay(liveDelayMillis)
            if (liveFailure) throw ProviderUnavailable("test")
            return livePayload
        }
        override fun close() = Unit
    }

    private class FakeAllBusesClient(private val payload: (Int) -> String) : BatumiAllBusesClient {
        @Volatile var calls = 0

        override suspend fun getAllBuses(): String = payload(calls++)
        override fun close() = Unit
    }

    private fun activation() = BffConfig.fromEnvironment(
        mapOf(
            "BATUMI_THETA_ENABLED" to "true",
            "BATUMI_THETA_OPERATOR_ACKNOWLEDGEMENT" to "I_APPROVE_THETA_PRODUCTION_USE",
        ),
    ).batumiTheta

    private class MutableClock(private var instant: Instant) : Clock() {
        override fun getZone(): ZoneId = ZoneId.of("UTC")
        override fun withZone(zone: ZoneId): Clock = this
        override fun instant(): Instant = instant
        fun advanceSeconds(seconds: Long) { instant = instant.plusSeconds(seconds) }
    }
}
