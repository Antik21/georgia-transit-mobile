package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.api.Arrival
import com.denis.georgiatransit.bff.api.ArrivalPage
import com.denis.georgiatransit.bff.api.ArrivalSource
import com.denis.georgiatransit.bff.api.AttributionLink
import com.denis.georgiatransit.bff.api.City
import com.denis.georgiatransit.bff.api.CityReadiness
import com.denis.georgiatransit.bff.api.CitySource
import com.denis.georgiatransit.bff.api.Direction
import com.denis.georgiatransit.bff.api.GeoPoint
import com.denis.georgiatransit.bff.api.Journey
import com.denis.georgiatransit.bff.api.JourneyLeg
import com.denis.georgiatransit.bff.api.JourneyPage
import com.denis.georgiatransit.bff.api.JourneySegment
import com.denis.georgiatransit.bff.api.JourneySegmentMode
import com.denis.georgiatransit.bff.api.LocalizedText
import com.denis.georgiatransit.bff.api.PositionKind
import com.denis.georgiatransit.bff.api.PublicEntityType
import com.denis.georgiatransit.bff.api.Route
import com.denis.georgiatransit.bff.api.RouteSchedule
import com.denis.georgiatransit.bff.api.Shape
import com.denis.georgiatransit.bff.api.Stop
import com.denis.georgiatransit.bff.api.EncodedPolylineShapeFormat
import com.denis.georgiatransit.bff.api.MaximumPublicIdLength
import com.denis.georgiatransit.bff.api.TransitModeValues
import com.denis.georgiatransit.bff.api.Vehicle
import com.denis.georgiatransit.bff.api.VehiclePage
import com.denis.georgiatransit.bff.api.isValidAttributionId
import com.denis.georgiatransit.bff.api.isValidCityId
import com.denis.georgiatransit.bff.api.parsePublicId
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.net.URI

private const val MaximumOpaqueValueLength = MaximumPublicIdLength
private const val MaximumAttributionUrlLength = 2_048
private const val MaximumRealtimeAgeSeconds = 86_400
private val colorPattern = Regex("#[0-9A-Fa-f]{6}")

/**
 * Rejects malformed normalized data before it can enter a cache or an HTTP response. The message
 * is intentionally generic because adapter output is untrusted provider data.
 */
object NormalizedResponseValidator {
    fun city(city: City) {
        if (!isValidCityId(city.id)) invalid()
        localized(city.name)
        point(city.center)
        city.mapBounds?.let { bounds ->
            point(GeoPoint(bounds.south, bounds.west))
            point(GeoPoint(bounds.north, bounds.east))
            if (bounds.south >= bounds.north || bounds.west >= bounds.east ||
                city.center.latitude !in bounds.south..bounds.north ||
                city.center.longitude !in bounds.west..bounds.east
            ) invalid()
        }
        finiteBetween(city.defaultZoom, 0.0, 22.0)
        if (city.capabilities.officialArrivals && !city.capabilities.arrivals) invalid()
        city.attribution.forEach(::attribution)
        if (city.attribution.map(AttributionLink::id).distinct().size != city.attribution.size) invalid()
        when (city.availability.readiness) {
            CityReadiness.DEVELOPMENT_FIXTURE -> {
                if (city.availability.source != CitySource.FIXTURE) invalid()
            }
            CityReadiness.PRODUCTION_READY -> {
                if (city.availability.source != CitySource.REVIEWED_ADAPTER) invalid()
            }
            CityReadiness.UNREVIEWED -> {
                if (city.availability.source != CitySource.UNREVIEWED_ADAPTER) invalid()
            }
        }
    }

    fun cities(cities: List<City>) {
        cities.forEach(::city)
        if (cities.map(City::id).distinct().size != cities.size) invalid()
    }

    fun routes(city: City, routes: List<Route>) {
        routes.forEach { route(city.id, it) }
        if (routes.map(Route::id).distinct().size != routes.size) invalid()
    }

    fun route(cityId: String, route: Route, expectedRouteId: String? = null) {
        val routeId = entityId(route.id, cityId, PublicEntityType.Route)
        if (expectedRouteId != null && route.id != expectedRouteId) invalid()
        opaque(route.providerId)
        if (route.providerId != routeId.suffix || route.shortName.isBlank() || !colorPattern.matches(route.color) ||
            !colorPattern.matches(route.textColor) || route.mode !in TransitModeValues.All
        ) {
            invalid()
        }
        localized(route.longName)
        route.directions.forEach { direction(cityId, routeId.provider, it) }
        if (route.directions.map(Direction::id).distinct().size != route.directions.size) invalid()
    }

    fun directionStops(cityId: String, route: Route, directionId: String, stops: List<Stop>) {
        val routeId = entityId(route.id, cityId, PublicEntityType.Route)
        directionForRoute(cityId, route, directionId)
        stops.forEach { stop(cityId, it, route.id, routeId.provider) }
        if (stops.map(Stop::id).distinct().size != stops.size) invalid()
    }

    fun shape(cityId: String, route: Route, directionId: String, shape: Shape) {
        directionForRoute(cityId, route, directionId)
        if (shape.format != EncodedPolylineShapeFormat || shape.precision !in 0..8 || shape.value.isBlank()) invalid()
        timestamp(shape.updatedAt)
    }

    fun routeSchedule(cityId: String, route: Route, directionId: String, date: LocalDate, schedule: RouteSchedule) {
        val routeId = entityId(route.id, cityId, PublicEntityType.Route)
        directionForRoute(cityId, route, directionId)
        if (schedule.serviceDate != date.toString() || schedule.routeId != route.id ||
            schedule.directionId != directionId
        ) invalid()
        val zone = try { ZoneId.of(schedule.timeZone) } catch (_: java.time.DateTimeException) { invalid() }
        val start = date.atStartOfDay(zone).toInstant()
        val end = date.plusDays(2).atStartOfDay(zone).toInstant()
        schedule.stops.forEach { stop ->
            if (entityId(stop.stopId, cityId, PublicEntityType.Stop).provider != routeId.provider) invalid()
            localized(stop.name)
            val times = stop.arrivalTimes.map(::timestamp)
            if (times.any { it < start || it >= end } || times.zipWithNext().any { (a, b) -> a >= b }) invalid()
        }
    }

    fun stops(city: City, stops: List<Stop>) {
        stops.forEach { stop(city.id, it) }
        if (stops.map(Stop::id).distinct().size != stops.size) invalid()
    }

    fun vehiclePage(
        cityId: String,
        route: Route,
        directionId: String?,
        page: VehiclePage,
    ) {
        val requestedRoute = entityId(route.id, cityId, PublicEntityType.Route)
        directionId?.let { directionForRoute(cityId, route, it) }
        timestamp(page.observedAt)
        if (page.maxAgeSeconds !in 0..MaximumRealtimeAgeSeconds) invalid()
        page.items.forEach { vehicle(cityId, requestedRoute.provider, route.id, directionId, it) }
    }

    fun arrivalPage(cityId: String, stopId: String, page: ArrivalPage) {
        val stop = entityId(stopId, cityId, PublicEntityType.Stop)
        timestamp(page.observedAt)
        arrivalSource(page.source)
        page.items.forEach { arrival(cityId, stop.provider, stopId, it) }
    }

    fun routeArrivalPage(cityId: String, routeId: String, page: ArrivalPage) {
        val route = entityId(routeId, cityId, PublicEntityType.Route)
        timestamp(page.observedAt)
        arrivalSource(page.source)
        page.items.forEach { item ->
            val stop = entityId(item.stopId, cityId, PublicEntityType.Stop)
            val itemRoute = entityId(item.routeId, cityId, PublicEntityType.Route)
            if (stop.provider != route.provider || itemRoute.provider != route.provider || item.routeId != routeId) invalid()
            arrivalFields(cityId, route.provider, item)
        }
    }

    fun journeyPage(cityId: String, page: JourneyPage, allowUntimed: Boolean = false) {
        timestamp(page.observedAt)
        when (page.source) {
            ArrivalSource.AGGREGATOR_REALTIME, ArrivalSource.SCHEDULE ->
                if ((page.source == ArrivalSource.AGGREGATOR_REALTIME) != page.realtime) invalid()
            // BFF-derived plans (ADR 0022); JourneyPlanResponseValidator checks their realtime flag.
            ArrivalSource.CLIENT_ESTIMATE -> Unit
            ArrivalSource.OFFICIAL_REALTIME -> invalid()
        }
        page.items.forEach { journey(cityId, it, allowUntimed && page.source == ArrivalSource.CLIENT_ESTIMATE) }
    }

    private fun attribution(link: AttributionLink) {
        if (!isValidAttributionId(link.id)) invalid()
        localized(link.label)
        if (link.url.length > MaximumAttributionUrlLength) invalid()
        val uri = try {
            URI(link.url)
        } catch (_: Exception) {
            invalid()
        }
        if (uri.scheme != "https" || uri.host.isNullOrBlank() || uri.userInfo != null || uri.fragment != null) invalid()
    }

    private fun stop(cityId: String, stop: Stop, requiredRouteId: String? = null, provider: String? = null) {
        val stopId = entityId(stop.id, cityId, PublicEntityType.Stop)
        opaque(stop.providerId)
        if (stop.providerId != stopId.suffix || stop.code.isBlank() || stop.mode !in TransitModeValues.All ||
            (provider != null && stopId.provider != provider)
        ) {
            invalid()
        }
        localized(stop.name)
        point(stop.position)
        // A bulk provider stop directory may not expose memberships. Route-specific stop paths
        // still pass requiredRouteId below and therefore cannot publish an empty routeIds list.
        if (stop.routeIds.distinct().size != stop.routeIds.size) invalid()
        stop.routeIds.forEach { routeId ->
            val route = entityId(routeId, cityId, PublicEntityType.Route)
            if (route.provider != stopId.provider) invalid()
        }
        if (requiredRouteId != null && requiredRouteId !in stop.routeIds) invalid()
    }

    private fun vehicle(
        cityId: String,
        provider: String,
        requestedRouteId: String,
        requestedDirectionId: String?,
        vehicle: Vehicle,
    ) {
        val vehicleId = entityId(vehicle.id, cityId, PublicEntityType.Vehicle)
        val route = entityId(vehicle.routeId, cityId, PublicEntityType.Route)
        if (vehicleId.provider != provider || route.provider != provider || vehicle.routeId != requestedRouteId) invalid()
        vehicle.directionId?.let { direction(cityId, provider, it) }
        if (requestedDirectionId != null && vehicle.directionId != requestedDirectionId) invalid()
        vehicle.nextStopId?.let {
            if (entityId(it, cityId, PublicEntityType.Stop).provider != provider) invalid()
        }
        point(vehicle.position)
        vehicle.bearing?.let { finiteBetween(it, 0.0, 360.0) }
        vehicle.observedAt?.let(::timestamp)
        vehicle.ageSeconds?.let { if (it !in 0..MaximumRealtimeAgeSeconds) invalid() }
        positionKind(vehicle.positionKind)
    }

    private fun arrival(cityId: String, provider: String, requestedStopId: String, arrival: Arrival) {
        val stop = entityId(arrival.stopId, cityId, PublicEntityType.Stop)
        val route = entityId(arrival.routeId, cityId, PublicEntityType.Route)
        if (stop.provider != provider || route.provider != provider || arrival.stopId != requestedStopId) invalid()
        arrivalFields(cityId, provider, arrival)
    }

    private fun arrivalFields(cityId: String, provider: String, arrival: Arrival) {
        arrival.vehicleId?.let { vehicleId ->
            if (entityId(vehicleId, cityId, PublicEntityType.Vehicle).provider != provider) invalid()
        }
        arrival.tripId?.let(::opaque)
        localized(arrival.headsign)
        arrival.headwayMinutes?.let { if (it !in 1..1440 || arrival.source != ArrivalSource.SCHEDULE) invalid() }
        arrival.scheduledAt?.let(::timestamp)
        arrival.expectedAt?.let(::timestamp)
        arrival.expectedInMinutes?.let { if (it !in 0..1_440) invalid() }
        arrivalSource(arrival.source)
    }

    private fun journey(cityId: String, journey: Journey, allowUntimed: Boolean) {
        val journeyId = entityId(journey.id, cityId, PublicEntityType.Journey)
        if (journey.transfers !in 0..6) invalid()
        if (journey.segments.isEmpty() && journey.legs.isEmpty()) invalid()
        if (journey.departureAt == null || journey.arrivalAt == null) {
            if (!allowUntimed || journey.departureAt != null || journey.arrivalAt != null || journey.legs.isNotEmpty()) invalid()
            journey.segments.forEach { segment ->
                if (segment.departureAt != null || segment.arrivalAt != null) invalid()
                journeySegment(cityId, journeyId.provider, segment)
            }
            return
        }
        val departure = timestamp(journey.departureAt)
        val arrival = timestamp(journey.arrivalAt)
        if (arrival.isBefore(departure)) invalid()
        var previousArrival = departure
        if (journey.segments.isEmpty()) {
            journey.legs.forEach { leg ->
                val (legDeparture, legArrival) = legacyJourneyLeg(cityId, journeyId.provider, leg)
                validateJourneyItemTimes(legDeparture, legArrival, departure, arrival, previousArrival)
                previousArrival = legArrival
            }
        } else {
            journey.segments.forEach { segment ->
                journeySegment(cityId, journeyId.provider, segment)
                val segmentDeparture = timestamp(segment.departureAt ?: invalid())
                val segmentArrival = timestamp(segment.arrivalAt ?: invalid())
                validateJourneyItemTimes(segmentDeparture, segmentArrival, departure, arrival, previousArrival)
                previousArrival = segmentArrival
            }
            val expectedLegacyLegs = journey.segments
                .filter { it.mode == JourneySegmentMode.TRANSIT }
                .map { it.toLegacyLeg() }
            if (journey.legs != expectedLegacyLegs) invalid()
        }
    }

    private fun validateJourneyItemTimes(
        itemDeparture: Instant,
        itemArrival: Instant,
        journeyDeparture: Instant,
        journeyArrival: Instant,
        previousArrival: Instant,
    ) {
        if (
            itemArrival.isBefore(itemDeparture) || itemDeparture.isBefore(journeyDeparture) ||
            itemArrival.isAfter(journeyArrival) || itemDeparture.isBefore(previousArrival)
        ) {
            invalid()
        }
    }

    private fun legacyJourneyLeg(cityId: String, provider: String, leg: JourneyLeg): Pair<Instant, Instant> {
        val route = entityId(leg.routeId, cityId, PublicEntityType.Route)
        if (route.provider != provider) invalid()
        direction(cityId, route.provider, leg.directionId)
        if (
            entityId(leg.fromStopId, cityId, PublicEntityType.Stop).provider != route.provider ||
            entityId(leg.toStopId, cityId, PublicEntityType.Stop).provider != route.provider
        ) {
            invalid()
        }
        return timestamp(leg.departureAt) to timestamp(leg.arrivalAt)
    }

    private fun journeySegment(cityId: String, provider: String, segment: JourneySegment) {
        if ((segment.routeId == null) != (segment.directionId == null)) invalid()
        segment.fromPosition?.let(::point)
        segment.toPosition?.let(::point)
        segment.fromStopName?.let(::localized)
        segment.toStopName?.let(::localized)
        if (segment.mode == JourneySegmentMode.TRANSIT) {
            val route = entityId(segment.routeId ?: invalid(), cityId, PublicEntityType.Route)
            if (route.provider != provider) invalid()
            direction(cityId, route.provider, segment.directionId ?: invalid())
            if (
                entityId(segment.fromStopId ?: invalid(), cityId, PublicEntityType.Stop).provider != route.provider ||
                entityId(segment.toStopId ?: invalid(), cityId, PublicEntityType.Stop).provider != route.provider
            ) {
                invalid()
            }
        } else {
            if (segment.routeId != null || segment.directionId != null) invalid()
            segment.fromStopId?.let { if (entityId(it, cityId, PublicEntityType.Stop).provider != provider) invalid() }
            segment.toStopId?.let { if (entityId(it, cityId, PublicEntityType.Stop).provider != provider) invalid() }
        }
    }

    private fun JourneySegment.toLegacyLeg(): JourneyLeg {
        if (mode != JourneySegmentMode.TRANSIT) invalid()
        return JourneyLeg(
            routeId = routeId ?: invalid(),
            directionId = directionId ?: invalid(),
            fromStopId = fromStopId ?: invalid(),
            toStopId = toStopId ?: invalid(),
            departureAt = departureAt ?: invalid(),
            arrivalAt = arrivalAt ?: invalid(),
        )
    }

    private fun direction(cityId: String, provider: String, direction: Direction) {
        direction(cityId, provider, direction.id)
        localized(direction.name)
        localized(direction.headsign)
    }

    private fun direction(cityId: String, provider: String, directionId: String) {
        if (entityId(directionId, cityId, PublicEntityType.Direction).provider != provider) invalid()
    }

    private fun directionForRoute(cityId: String, route: Route, directionId: String) {
        val routeId = entityId(route.id, cityId, PublicEntityType.Route)
        if (route.directions.none { it.id == directionId }) invalid()
        direction(cityId, routeId.provider, directionId)
    }

    private fun localized(value: LocalizedText) {
        if (value.ru.isBlank() || value.en.isBlank() || value.ka.isBlank()) invalid()
        if (listOfNotNull(value.uk, value.de, value.fr, value.ar, value.hi, value.zh, value.th).any(String::isBlank)) invalid()
    }

    private fun positionKind(value: PositionKind) {
        when (value) {
            PositionKind.GPS,
            PositionKind.ESTIMATED,
            PositionKind.UNKNOWN,
            -> Unit
        }
    }

    private fun arrivalSource(value: ArrivalSource) {
        when (value) {
            ArrivalSource.OFFICIAL_REALTIME,
            ArrivalSource.AGGREGATOR_REALTIME,
            ArrivalSource.SCHEDULE,
            ArrivalSource.CLIENT_ESTIMATE,
            -> Unit
        }
    }

    private fun point(point: GeoPoint) {
        finiteBetween(point.latitude, -90.0, 90.0)
        finiteBetween(point.longitude, -180.0, 180.0)
    }

    private fun finiteBetween(value: Double, minimum: Double, maximum: Double) {
        if (!value.isFinite() || value !in minimum..maximum) invalid()
    }

    private fun timestamp(value: String): Instant {
        if (value.isBlank() || !value.endsWith("Z")) invalid()
        return try {
            Instant.parse(value)
        } catch (_: Exception) {
            invalid()
        }
    }

    private fun opaque(value: String) {
        if (value.isBlank() || value.length > MaximumOpaqueValueLength || value.any(Char::isWhitespace)) invalid()
    }

    private fun entityId(value: String, cityId: String, entityType: PublicEntityType) =
        parsePublicId(value, cityId, entityType) ?: invalid()

    private fun invalid(): Nothing =
        throw ProviderNormalizedSchemaFailure("The provider returned an invalid normalized response")

}
