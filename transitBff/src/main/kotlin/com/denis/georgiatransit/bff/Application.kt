package com.denis.georgiatransit.bff

import com.denis.georgiatransit.bff.analytics.ProductAnalyticsPublisher
import com.denis.georgiatransit.bff.analytics.productAnalyticsRoute
import com.denis.georgiatransit.bff.api.ApiError
import com.denis.georgiatransit.bff.api.ErrorEnvelope
import com.denis.georgiatransit.bff.api.GeoPoint
import com.denis.georgiatransit.bff.api.HealthResponse
import com.denis.georgiatransit.bff.api.InternalServerError
import com.denis.georgiatransit.bff.api.InvalidArgument
import com.denis.georgiatransit.bff.api.KnownCityIds
import com.denis.georgiatransit.bff.api.PublicEntityType
import com.denis.georgiatransit.bff.api.ServiceFailure
import com.denis.georgiatransit.bff.api.JourneyPlanRequest
import com.denis.georgiatransit.bff.api.WalkingEstimateRequest
import com.denis.georgiatransit.bff.api.toQuery
import com.denis.georgiatransit.bff.api.locale
import com.denis.georgiatransit.bff.api.mode
import com.denis.georgiatransit.bff.api.pathCityId
import com.denis.georgiatransit.bff.api.requiredInstant
import com.denis.georgiatransit.bff.api.requiredPathPublicId
import com.denis.georgiatransit.bff.api.requiredQueryDouble
import com.denis.georgiatransit.bff.api.requiredQueryInt
import com.denis.georgiatransit.bff.api.requiredQueryPublicId
import com.denis.georgiatransit.bff.api.validateGeoPoint
import com.denis.georgiatransit.bff.api.validateLocale
import com.denis.georgiatransit.bff.config.BffConfig
import com.denis.georgiatransit.bff.config.BffConfigurationException
import com.denis.georgiatransit.bff.config.RuntimeMode
import com.denis.georgiatransit.bff.control.RuntimeCapabilityControl
import com.denis.georgiatransit.bff.observability.BffObservability
import com.denis.georgiatransit.bff.observability.HttpOperation
import com.denis.georgiatransit.bff.observability.ProbeRunner
import com.denis.georgiatransit.bff.observability.TelemetryProvider
import com.denis.georgiatransit.bff.provider.DemoFixtureTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.JourneyQuery
import com.denis.georgiatransit.bff.provider.WalkingQuery
import com.denis.georgiatransit.bff.provider.ProviderRegistry
import com.denis.georgiatransit.bff.provider.kutaisi.AzryClient
import com.denis.georgiatransit.bff.provider.kutaisi.KutaisiAzryTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.kutaisi.KutaisiOsmTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.SyntheticProbeProvider
import com.denis.georgiatransit.bff.provider.TransitousTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.TransitousClient
import com.denis.georgiatransit.bff.provider.TtcClient
import com.denis.georgiatransit.bff.provider.TtcTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.BatumiThetaTransitProviderAdapter
import com.denis.georgiatransit.bff.provider.BatumiThetaClient
import com.denis.georgiatransit.bff.provider.BatumiBatBusAllBusesClient
import com.denis.georgiatransit.bff.provider.staticcatalog.StaticCatalog
import com.denis.georgiatransit.bff.provider.staticcatalog.StaticCatalogAdapter
import com.denis.georgiatransit.bff.service.JourneyPlanService
import com.denis.georgiatransit.bff.service.TransitService
import com.denis.georgiatransit.bff.map.MapArea
import com.denis.georgiatransit.bff.map.MapProxy
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.ContentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationStopped
import io.ktor.server.application.createApplicationPlugin
import io.ktor.server.application.hooks.ResponseSent
import io.ktor.server.application.install
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.calllogging.CallLogging
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.ContentTransformationException
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.request.header
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route
import io.ktor.server.routing.routing
import io.ktor.util.AttributeKey
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CancellationException
import io.ktor.serialization.ContentConvertException
import kotlinx.serialization.json.Json

private val RequestIdAttribute = AttributeKey<String>("request-id")
private val HttpOperationAttribute = AttributeKey<HttpOperation>("http-operation")
private val HttpStartedAtNanosAttribute = AttributeKey<Long>("http-started-at-nanos")
private val HttpMetricsRecordedAttribute = AttributeKey<Unit>("http-metrics-recorded")
private val safeRequestId = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
private const val RouteIdParameter = "routeId"
private const val DirectionIdParameter = "directionId"
private const val StopIdParameter = "stopId"
private const val LimitPerStopParameter = "limitPerStop"

private val RequestId = createApplicationPlugin("RequestId") {
    onCall { call ->
        // Metrics is an internal scrape body, not a client API response; do not echo or create a
        // per-scrape request identifier that could be mistaken for an exported telemetry label.
        if (call.request.path() == "/metrics") return@onCall
        val requestId = call.request.header(HttpHeaders.XRequestId)
            ?.takeIf(safeRequestId::matches)
            ?: UUID.randomUUID().toString()
        call.attributes.put(RequestIdAttribute, requestId)
        call.response.header(HttpHeaders.XRequestId, requestId)
    }
}

private class HttpMetricsConfiguration {
    lateinit var observability: BffObservability
}

private val HttpMetrics = createApplicationPlugin("HttpMetrics", ::HttpMetricsConfiguration) {
    val observability = pluginConfig.observability
    onCall { call ->
        call.attributes.put(HttpStartedAtNanosAttribute, System.nanoTime())
    }
    // ResponseSent proceeds through the engine send phase first, so the status is the final
    // response status rather than the nullable value visible while a route is still responding.
    on(ResponseSent) { call ->
        if (!call.attributes.contains(HttpOperationAttribute) || !call.attributes.contains(HttpStartedAtNanosAttribute)) {
            return@on
        }
        if (call.attributes.contains(HttpMetricsRecordedAttribute)) return@on
        val finalStatus = call.response.status() ?: return@on
        call.attributes.put(HttpMetricsRecordedAttribute, Unit)
        observability.recordHttp(
            operation = call.attributes[HttpOperationAttribute],
            statusCode = finalStatus.value,
            durationNanos = System.nanoTime() - call.attributes[HttpStartedAtNanosAttribute],
        )
    }
}

fun main() {
    val config = BffConfig.fromEnvironment()
    embeddedServer(Netty, host = config.host, port = config.port) {
        transitBffModule(config)
    }.start(wait = true)
}

fun Application.transitBffModule(config: BffConfig = BffConfig.fromEnvironment()) {
    val timetableDirectory = config.capabilityControlStateDirectory?.resolve("stop-timetables")
    val zugdidi = (config.zugdidiStaticCsv ?: config.zugdidiPreviewCsv)?.let { csv ->
        StaticCatalogAdapter(csv, production = config.zugdidiStaticCsv != null, catalog = StaticCatalog.Zugdidi, timetableDirectory = timetableDirectory)
    }
    val borjomi = config.borjomiStaticCsv?.let { csv ->
        StaticCatalogAdapter(csv, production = config.mode == RuntimeMode.PRODUCTION, catalog = StaticCatalog.Borjomi, timetableDirectory = timetableDirectory)
    }
    val observability = BffObservability(
        config = config,
        allowedProviders = buildSet {
            if (config.mode == RuntimeMode.DEVELOPMENT && config.fixturesEnabled) {
                add(KnownCityIds.Demo to TelemetryProvider.FIXTURE)
            }
            borjomi?.let { add(KnownCityIds.Borjomi to it.telemetryProvider) }
            zugdidi?.let { add(KnownCityIds.Zugdidi to it.telemetryProvider) }
            if (config.transitous.isActivated) add(KnownCityIds.Tbilisi to TelemetryProvider.TRANSITOUS)
            if (config.ttc.isActivated) add(KnownCityIds.Tbilisi to TelemetryProvider.TTC)
            if (config.batumiTheta.isActivated) add(KnownCityIds.Batumi to TelemetryProvider.BATUMI_THETA)
            if (config.kutaisiOsmEnabled) add(KnownCityIds.Kutaisi to TelemetryProvider.KUTAISI_OSM)
            if (config.kutaisiAzry.enabled) add(KnownCityIds.Kutaisi to TelemetryProvider.KUTAISI_AZRY)
        },
    )
    val adapters = buildList {
        if (config.mode == RuntimeMode.DEVELOPMENT && config.fixturesEnabled) {
            add(DemoFixtureTransitProviderAdapter())
        }
        borjomi?.let(::add)
        zugdidi?.let(::add)
        // Construction is the final activation gate: no Transitous HTTP client exists before the
        // explicit policy/contact prerequisites pass. It performs no startup probe.
        if (config.transitous.isActivated) {
            add(
                TransitousTransitProviderAdapter(
                    activation = config.transitous,
                    client = TransitousClient(config.transitous, observability = observability),
                ),
            )
        }
        // As with Transitous, construction is the final activation gate and does not make an
        // upstream request. TTC remains absent until its explicit server-only config is valid.
        if (config.ttc.isActivated) {
            add(
                TtcTransitProviderAdapter(
                    activation = config.ttc,
                    client = TtcClient(config.ttc, observability = observability),
                ),
            )
        }
        if (config.batumiTheta.isActivated) {
            add(
                BatumiThetaTransitProviderAdapter(
                    activation = config.batumiTheta,
                    client = BatumiThetaClient(config.batumiTheta),
                    allBusesClient = BatumiBatBusAllBusesClient(),
                    timetableDirectory = timetableDirectory,
                    observability = observability,
                ),
            )
        }
        if (config.kutaisiOsmEnabled) add(KutaisiOsmTransitProviderAdapter())
        if (config.kutaisiAzry.enabled) {
            add(KutaisiAzryTransitProviderAdapter(AzryClient(requireNotNull(config.kutaisiAzry.apiKey))))
        }
    }
    val registry = ProviderRegistry(adapters)
    if (config.mode == RuntimeMode.PRODUCTION && !registry.isReady) {
        throw BffConfigurationException(
            "No production provider adapters are configured; production startup fails closed",
        )
    }
    val capabilityControl = RuntimeCapabilityControl(
        // An explicit Zugdidi CSV opts into fixture visibility without registering the demo city.
        config = if (config.zugdidiPreviewCsv == null) config else config.copy(fixturesEnabled = true),
        registry = registry,
        audit = environment.log::info,
        capabilityTelemetryObserver = observability::recordCapabilitySnapshot,
    ).also(RuntimeCapabilityControl::start)
    adapters.filterIsInstance<BatumiThetaTransitProviderAdapter>().forEach { adapter ->
        adapter.startGlobalFeed(
            enabled = {
                capabilityControl.current().cities[KnownCityIds.Batumi]?.city?.capabilities?.let { capabilities ->
                    capabilities.vehiclePositions || capabilities.arrivals
                } == true
            },
            onSchemaFailure = { capability ->
                capabilityControl.observeSchemaDrift(KnownCityIds.Batumi, capability)
            },
        )
    }
    adapters.filterIsInstance<KutaisiAzryTransitProviderAdapter>().forEach { adapter ->
        adapter.startJourneyPlanning(
            enabled = { capabilityControl.current().cities[KnownCityIds.Kutaisi]?.city?.capabilities?.tripPlanning == true },
            onFailure = { environment.log.warn("Kutaisi journey planning could not refresh the network") },
        )
    }
    val service = TransitService(
        capabilitySnapshots = capabilityControl,
        directoryCacheTtlSeconds = config.directoryCacheTtlSeconds,
        shapeCacheTtlSeconds = config.shapeCacheTtlSeconds,
        realtimeSingleFlightSeconds = config.realtimeSingleFlightSeconds,
        observability = observability,
        schemaDriftObserver = capabilityControl::observeSchemaDrift,
    )
    val journeyPlanService = JourneyPlanService(capabilityControl, observability)
    val mapProxy = config.map.takeIf { it.isActivated }?.let {
        val areas = buildSet {
            if (config.zugdidiPreviewCsv == null) add(MapArea.Batumi)
            if (borjomi != null) add(MapArea.Borjomi)
            if (zugdidi != null) add(MapArea.Zugdidi)
        }
        MapProxy(it, areas = areas)
    }
    fun kutaisiMapEnabled(): Boolean =
        capabilityControl.current().cities[KnownCityIds.Kutaisi]?.city?.capabilities?.stops == true
    val probeRunner = ProbeRunner(
        config = config,
        service = service,
        targets = adapters.filterIsInstance<SyntheticProbeProvider>().flatMap(SyntheticProbeProvider::probeTargets),
        observability = observability,
        audit = environment.log::info,
    ).also(ProbeRunner::start)

    val analytics = config.analytics?.let(::ProductAnalyticsPublisher)
    install(RequestId)
    install(HttpMetrics) { this.observability = observability }
    install(CallLogging) {
        format { call ->
            val requestId = if (call.attributes.contains(RequestIdAttribute)) {
                call.attributes[RequestIdAttribute]
            } else {
                "unassigned"
            }
            "${call.request.httpMethod.value} ${call.request.path()} status=" +
                "${call.response.status()?.value ?: 0} requestId=$requestId"
        }
    }
    install(ContentNegotiation) {
        json(Json {
            encodeDefaults = true
            explicitNulls = false
            prettyPrint = false
        })
    }
    install(StatusPages) {
        exception<ServiceFailure> { call, failure -> call.respondFailure(failure) }
        exception<CancellationException> { _, exception -> throw exception }
        exception<Throwable> { call, _ ->
            this@transitBffModule.environment.log.error(
                "request_failure classification=internal status=500 requestId=${call.requestId()}",
            )
            call.respondFailure(InternalServerError())
        }
    }
    monitor.subscribe(ApplicationStopped) {
        analytics?.close()
        probeRunner.close()
        capabilityControl.close()
        service.close()
        mapProxy?.close()
        adapters.filterIsInstance<AutoCloseable>().forEach(AutoCloseable::close)
    }

    routing {
        productAnalyticsRoute(analytics?.let { it::publish })
        if (mapProxy != null) mapRoutes(mapProxy, ::kutaisiMapEnabled)
        get("/healthz") {
            call.markHttpOperation(HttpOperation.HEALTH)
            val ready = service.isReady
            val status = if (ready) "ready" else "not_ready"
            call.respond(
                if (ready) HttpStatusCode.OK else HttpStatusCode.ServiceUnavailable,
                HealthResponse(status = status, mode = config.mode.name.lowercase()),
            )
        }

        if (config.metricsEnabled) {
            get("/metrics") {
                // This route intentionally has no HttpOperation marker: scraping must not create
                // telemetry feedback or exercise provider/cache/circuit paths.
                call.respondText(
                    text = observability.render(),
                    contentType = ContentType.parse("text/plain; version=0.0.4; charset=utf-8"),
                )
            }
        }

        route("/v1/cities") {
            get {
                call.markHttpOperation(HttpOperation.CITIES)
                val cities = service.cities(allowUntimedJourneys = call.request.queryParameters["untimedJourneys"] == "true")
                call.respond(mapProxy?.withCityCoverage(cities) ?: cities)
            }

            route("/{cityId}") {
                get("/routes") {
                    call.markHttpOperation(HttpOperation.LIST_ROUTES)
                    val cityId = call.pathCityId()
                    val page = service.routes(cityId, call.locale(), call.mode())
                    val etag = service.routeEtag(page)
                    call.response.header(HttpHeaders.ETag, etag)
                    if (call.request.header(HttpHeaders.IfNoneMatch).matchesEtag(etag)) {
                        call.respond(HttpStatusCode.NotModified)
                    } else {
                        call.respond(page)
                    }
                }
                get("/routes/{$RouteIdParameter}") {
                    call.markHttpOperation(HttpOperation.ROUTE)
                    val cityId = call.pathCityId()
                    val routeId = call.requiredPathPublicId(RouteIdParameter, cityId, PublicEntityType.Route)
                    call.respond(service.route(cityId, routeId, call.locale()))
                }
                get("/routes/{$RouteIdParameter}/arrivals") {
                    call.markHttpOperation(HttpOperation.ARRIVALS)
                    val cityId = call.pathCityId()
                    val routeId = call.requiredPathPublicId(RouteIdParameter, cityId, PublicEntityType.Route)
                    val limitPerStop = call.requiredQueryInt(LimitPerStopParameter, 1, 100)
                    call.respond(service.routeArrivals(cityId, routeId, limitPerStop, call.locale()))
                }
                get("/routes/{$RouteIdParameter}/directions/{$DirectionIdParameter}/stops") {
                    call.markHttpOperation(HttpOperation.DIRECTION_STOPS)
                    val cityId = call.pathCityId()
                    val routeId = call.requiredPathPublicId(RouteIdParameter, cityId, PublicEntityType.Route)
                    val directionId = call.requiredPathPublicId(DirectionIdParameter, cityId, PublicEntityType.Direction)
                    call.respond(service.directionStops(cityId, routeId, directionId, call.locale()))
                }
                get("/routes/{$RouteIdParameter}/directions/{$DirectionIdParameter}/shape") {
                    call.markHttpOperation(HttpOperation.SHAPE)
                    val cityId = call.pathCityId()
                    val routeId = call.requiredPathPublicId(RouteIdParameter, cityId, PublicEntityType.Route)
                    val directionId = call.requiredPathPublicId(DirectionIdParameter, cityId, PublicEntityType.Direction)
                    call.respond(service.shape(cityId, routeId, directionId))
                }
                transitScheduleRoute(service)
                get("/vehicles") {
                    call.markHttpOperation(HttpOperation.VEHICLES)
                    val cityId = call.pathCityId()
                    val routeId = call.requiredQueryPublicId(RouteIdParameter, cityId, PublicEntityType.Route)
                    val directionId = call.request.queryParameters[DirectionIdParameter]?.also {
                        com.denis.georgiatransit.bff.api.validatePublicId(
                            it,
                            cityId,
                            PublicEntityType.Direction,
                            DirectionIdParameter,
                        )
                    }
                    call.respond(service.vehicles(cityId, routeId, directionId))
                }
                get("/stops/nearby") {
                    call.markHttpOperation(HttpOperation.NEARBY_STOPS)
                    val cityId = call.pathCityId()
                    val location = GeoPoint(
                        latitude = call.requiredQueryDouble("lat", -90.0, 90.0),
                        longitude = call.requiredQueryDouble("lon", -180.0, 180.0),
                    )
                    val radiusMeters = call.requiredQueryInt("radiusMeters", 1, 50_000)
                    val limit = call.requiredQueryInt("limit", 1, 100)
                    call.respond(service.nearbyStops(cityId, location, radiusMeters, limit, call.locale()))
                }
                get("/stops/{$StopIdParameter}/arrivals") {
                    call.markHttpOperation(HttpOperation.ARRIVALS)
                    val cityId = call.pathCityId()
                    val stopId = call.requiredPathPublicId(StopIdParameter, cityId, PublicEntityType.Stop)
                    val limit = call.requiredQueryInt("limit", 1, 100)
                    call.respond(service.arrivals(cityId, stopId, limit, call.locale()))
                }
                get("/journeys") {
                    call.markHttpOperation(HttpOperation.JOURNEYS)
                    val cityId = call.pathCityId()
                    val query = JourneyQuery(
                        from = GeoPoint(
                            latitude = call.requiredQueryDouble("fromLat", -90.0, 90.0),
                            longitude = call.requiredQueryDouble("fromLon", -180.0, 180.0),
                        ),
                        to = GeoPoint(
                            latitude = call.requiredQueryDouble("toLat", -90.0, 90.0),
                            longitude = call.requiredQueryDouble("toLon", -180.0, 180.0),
                        ),
                        departureAt = call.requiredInstant("departureAt"),
                        locale = call.locale(),
                        maxTransfers = call.requiredQueryInt("maxTransfers", 0, 6),
                    )
                    call.respond(service.journeys(cityId, query))
                }
                post("/walking-estimate") {
                    call.markHttpOperation(HttpOperation.WALKING_ESTIMATE)
                    call.disallowCaching()
                    val cityId = call.pathCityId()
                    val request = call.receivePrivateBody<WalkingEstimateRequest>("walking estimate request")
                    val estimate = service.walkingEstimate(
                        cityId = cityId,
                        query = WalkingQuery(
                            from = validateGeoPoint(request.from),
                            to = validateGeoPoint(request.to),
                            locale = validateLocale(request.locale),
                        ),
                    )
                    call.respond(estimate)
                }
                post("/journeys/plan") {
                    call.markHttpOperation(HttpOperation.JOURNEY_PLAN)
                    call.disallowCaching()
                    val cityId = call.pathCityId()
                    val query = call.receivePrivateBody<JourneyPlanRequest>("journey plan request").toQuery(Instant.now())
                    call.respond(journeyPlanService.plan(cityId, query, call.request.queryParameters["untimedJourneys"] == "true"))
                }
            }
        }
    }
}

/**
 * Set before decoding so the privacy cache directives also cover normalized failures (ADR 0008).
 * Ktor's CallLogging logs path and status only, never the body.
 */
private fun ApplicationCall.disallowCaching() {
    response.header(HttpHeaders.CacheControl, "no-store, no-cache, max-age=0")
    response.header(HttpHeaders.Pragma, "no-cache")
}

private suspend inline fun <reified T : Any> ApplicationCall.receivePrivateBody(name: String): T =
    try {
        receive<T>()
    } catch (_: BadRequestException) {
        throw InvalidArgument("$name must be valid JSON")
    } catch (_: ContentTransformationException) {
        throw InvalidArgument("$name must use application/json")
    } catch (_: ContentConvertException) {
        throw InvalidArgument("$name must be valid JSON")
    }

internal fun ApplicationCall.markHttpOperation(operation: HttpOperation) {
    if (!attributes.contains(HttpOperationAttribute)) attributes.put(HttpOperationAttribute, operation)
}

private suspend fun ApplicationCall.respondFailure(failure: ServiceFailure) {
    failure.retryAfterSeconds?.let { response.header(HttpHeaders.RetryAfter, it.toString()) }
    respond(
        failure.status,
        ErrorEnvelope(
            ApiError(
                code = failure.errorCode,
                message = failure.message,
                retryAfterSeconds = failure.retryAfterSeconds,
                requestId = requestId(),
            ),
        ),
    )
}

private fun ApplicationCall.requestId(): String =
    if (attributes.contains(RequestIdAttribute)) attributes[RequestIdAttribute] else UUID.randomUUID().toString()

private fun String?.matchesEtag(etag: String): Boolean =
    this?.split(',')?.any { candidate ->
        val normalized = candidate.trim()
        normalized == "*" || normalized.removePrefix("W/").trim() == etag
    } == true
