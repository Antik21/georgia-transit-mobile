package com.denis.georgiatransit.shared.presentation.map

import com.denis.georgiatransit.shared.domain.model.DirectionId
import com.denis.georgiatransit.shared.domain.model.GeoPoint
import com.denis.georgiatransit.shared.domain.model.RouteId
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.sqrt

/** A route polyline prepared once per geometry revision for inexpensive animation frames. */
internal class PreparedVehicleRoutePath private constructor(
    val routeId: RouteId,
    val directionId: DirectionId?,
    private val points: List<GeoPoint>,
    private val cumulativeMeters: DoubleArray,
    val lengthMeters: Double,
    val isLoop: Boolean,
) {
    fun projections(point: GeoPoint): List<VehicleRouteProjection> {
        val ranked = points.zipWithNext().mapIndexedNotNull { index, (start, end) ->
            projectOnSegment(point, start, end, cumulativeMeters[index], cumulativeMeters[index + 1])
        }.sortedBy(VehicleRouteProjection::distanceMeters)
        val closest = ranked.firstOrNull() ?: return emptyList()
        val retained = mutableListOf<VehicleRouteProjection>()
        ranked.forEach { candidate ->
            if (
                candidate.distanceMeters <= MAX_PROJECTION_METERS &&
                candidate.distanceMeters - closest.distanceMeters <= PROJECTION_CANDIDATE_WINDOW_METERS &&
                retained.none { existing ->
                    alongSeparation(candidate.alongMeters, existing.alongMeters) <= PROJECTION_EQUIVALENT_ALONG_METERS
                }
            ) {
                retained += candidate
            }
        }
        return retained.take(MAX_PROJECTION_CANDIDATES)
    }

    fun positionAt(alongMeters: Double): GeoPoint {
        val target = if (isLoop) alongMeters.positiveModulo(lengthMeters) else alongMeters.coerceIn(0.0, lengthMeters)
        if (target <= 0.0) return points.first()
        if (!isLoop && target >= lengthMeters) return points.last()
        var low = 0
        var high = cumulativeMeters.lastIndex - 1
        while (low < high) {
            val mid = (low + high) ushr 1
            if (cumulativeMeters[mid + 1] < target) low = mid + 1 else high = mid
        }
        val startDistance = cumulativeMeters[low]
        val segmentLength = cumulativeMeters[low + 1] - startDistance
        val fraction = if (segmentLength <= MIN_SEGMENT_METERS) 0.0 else ((target - startDistance) / segmentLength).coerceIn(0.0, 1.0)
        return interpolate(points[low], points[low + 1], fraction)
    }

    /**
     * Returns the travel heading along the route near [alongMeters]. Sampling a short distance
     * ahead blends the heading as the marker enters a corner instead of snapping only after the
     * projected position has crossed a polyline vertex.
     */
    fun bearingAt(alongMeters: Double, forward: Boolean): Double? {
        val direction = if (forward) 1.0 else -1.0
        val current = positionAt(alongMeters)
        val ahead = positionAt(alongMeters + direction * BEARING_SAMPLE_METERS)
        if (distanceMeters(current, ahead) >= MIN_BEARING_DISTANCE_METERS) {
            return bearingDegrees(current, ahead)
        }
        val behind = positionAt(alongMeters - direction * BEARING_SAMPLE_METERS)
        return bearingDegrees(behind, current).takeIf {
            distanceMeters(behind, current) >= MIN_BEARING_DISTANCE_METERS
        }
    }

    fun alongSeparation(first: Double, second: Double): Double {
        val direct = abs(first - second)
        if (!isLoop) return direct
        val wrapped = direct.positiveModulo(lengthMeters)
        return minOf(wrapped, lengthMeters - wrapped)
    }

    companion object {
        fun from(polyline: MapPolyline): PreparedVehicleRoutePath? {
            if (polyline.points.size < 2) return null
            val retained = mutableListOf(polyline.points.first())
            val cumulative = mutableListOf(0.0)
            polyline.points.drop(1).forEach { point ->
                val segment = distanceMeters(retained.last(), point)
                if (segment >= MIN_SEGMENT_METERS) {
                    retained += point
                    cumulative += cumulative.last() + segment
                }
            }
            val length = cumulative.lastOrNull() ?: return null
            if (retained.size < 2 || length < MIN_PATH_METERS) return null
            return PreparedVehicleRoutePath(
                routeId = polyline.routeId,
                directionId = polyline.directionId,
                points = retained,
                cumulativeMeters = cumulative.toDoubleArray(),
                lengthMeters = length,
                isLoop = distanceMeters(retained.first(), retained.last()) <= LOOP_CLOSURE_METERS,
            )
        }
    }
}

internal data class VehicleRouteProjection(
    val alongMeters: Double,
    val distanceMeters: Double,
    val point: GeoPoint,
)

/** One immutable movement segment; frame lookup is logarithmic in route vertex count. */
internal data class VehicleRouteMotion(
    val path: PreparedVehicleRoutePath,
    val startAlongMeters: Double,
    val deltaMeters: Double,
    val score: Double,
    val travelForward: Boolean? = if (abs(deltaMeters) >= MIN_JOURNEY_HEADING_MOVEMENT_METERS) deltaMeters > 0.0 else null,
    val oppositeEvidenceMeters: Double = 0.0,
    val oppositeEvidenceCount: Int = 0,
) {
    val endAlongMeters: Double get() = startAlongMeters + deltaMeters
    val endPoint: GeoPoint get() = path.positionAt(startAlongMeters + deltaMeters)

    fun positionAt(fraction: Double): GeoPoint =
        path.positionAt(startAlongMeters + deltaMeters * fraction.coerceIn(0.0, 1.0))

    fun bearingAt(fraction: Double): Double? = travelForward?.let { forward ->
        path.bearingAt(
            alongMeters = startAlongMeters + deltaMeters * fraction.coerceIn(0.0, 1.0),
            forward = forward,
        )
    }
}

internal fun VehicleTrack.interpolationFraction(nowMillis: Long): Double {
    val start = interpolationStartedAtMonotonicMillis ?: return 1.0
    return ((nowMillis - start).toDouble() / VEHICLE_INTERPOLATION_DURATION_MILLIS).coerceIn(0.0, 1.0)
}

internal object VehicleRoutePathInterpolator {
    fun prepare(polylines: List<MapPolyline>): Map<RouteId, List<PreparedVehicleRoutePath>> =
        polylines.mapNotNull(PreparedVehicleRoutePath::from).groupBy(PreparedVehicleRoutePath::routeId)

    fun motion(
        from: GeoPoint,
        to: GeoPoint,
        directionId: DirectionId?,
        candidates: List<PreparedVehicleRoutePath>,
        previousMotion: VehicleRouteMotion? = null,
        initialBearing: Double? = null,
    ): VehicleRouteMotion? {
        val exactDirection = directionId?.let { requested -> candidates.filter { it.directionId == requested } }.orEmpty()
        val scoped = exactDirection.takeIf(List<PreparedVehicleRoutePath>::isNotEmpty) ?: candidates
        val ranked = scoped.mapNotNull { path -> motionOnPath(from, to, path, previousMotion) }.sortedBy(VehicleRouteMotion::score)
        val best = ranked.firstOrNull() ?: return null
        if (
            previousMotion == null && exactDirection.isEmpty() &&
            ranked.getOrNull(1)?.let { it.score - best.score < PATH_AMBIGUITY_METERS } == true
        ) {
            return null
        }
        // A single polyline can contain both directions of the same street. The sign
        // of travel is transferable only between nearby offsets on that polyline.
        val previous = previousMotion?.takeIf {
            it.path === best.path &&
                best.path.alongSeparation(it.endAlongMeters, best.startAlongMeters) <= PROJECTION_EQUIVALENT_ALONG_METERS
        }
        if (previous?.travelForward != null) return best.withStableDirection(previous)
        if (initialBearing == null || best.travelForward != null) return best
        // A single position has no travel direction. Use the last heading to orient the route tangent.
        val forwardBearing = best.path.bearingAt(best.endAlongMeters, forward = true) ?: return best
        val difference = (forwardBearing - initialBearing + 180.0).positiveModulo(360.0) - 180.0
        return best.copy(travelForward = abs(difference) <= 90.0)
    }

    /** A single GPS setback must not turn a vehicle around on an otherwise stable route. */
    private fun VehicleRouteMotion.withStableDirection(previous: VehicleRouteMotion): VehicleRouteMotion {
        if (abs(deltaMeters) < MIN_MEANINGFUL_MOVEMENT_METERS) {
            return copy(
                travelForward = previous.travelForward,
                oppositeEvidenceMeters = previous.oppositeEvidenceMeters,
                oppositeEvidenceCount = previous.oppositeEvidenceCount,
            )
        }
        val observedForward = deltaMeters > 0.0
        if (observedForward == previous.travelForward) {
            // Small forward recoveries must cancel earlier GPS setbacks too. Otherwise several
            // independent setbacks can add up to a false reversal while the vehicle stays put.
            val remainingEvidence = (previous.oppositeEvidenceMeters - abs(deltaMeters)).coerceAtLeast(0.0)
            return if (remainingEvidence < MIN_RETAINED_OPPOSITE_EVIDENCE_METERS) {
                copy(travelForward = previous.travelForward)
            } else {
                copy(
                    travelForward = previous.travelForward,
                    oppositeEvidenceMeters = remainingEvidence,
                    oppositeEvidenceCount = previous.oppositeEvidenceCount,
                )
            }
        }
        val evidenceMeters = previous.oppositeEvidenceMeters + abs(deltaMeters)
        val evidenceCount = previous.oppositeEvidenceCount + 1
        return if (evidenceCount >= MIN_OPPOSITE_OBSERVATIONS && evidenceMeters >= MIN_OPPOSITE_TRAVEL_METERS) {
            copy(travelForward = observedForward)
        } else {
            copy(
                travelForward = previous.travelForward,
                oppositeEvidenceMeters = evidenceMeters,
                oppositeEvidenceCount = evidenceCount,
            )
        }
    }

    private fun motionOnPath(
        from: GeoPoint,
        to: GeoPoint,
        path: PreparedVehicleRoutePath,
        previousMotion: VehicleRouteMotion?,
    ): VehicleRouteMotion? {
        val starts = path.projections(from)
        val ends = path.projections(to)
        if (starts.isEmpty() || ends.isEmpty()) return null
        val directDistance = distanceMeters(from, to)
        val continuityAlong = previousMotion?.takeIf { it.path === path }?.endAlongMeters
        return starts.flatMap { start ->
            ends.mapNotNull { end ->
                var delta = end.alongMeters - start.alongMeters
                if (path.isLoop && abs(delta) > path.lengthMeters / 2.0) {
                    delta += if (delta > 0.0) -path.lengthMeters else path.lengthMeters
                }
                if (
                    abs(delta) > maxOf(
                        MAX_MINIMUM_PATH_MOVEMENT_METERS,
                        directDistance * MAX_PATH_TO_DIRECT_RATIO + PATH_DISTANCE_ALLOWANCE_METERS,
                    )
                ) {
                    return@mapNotNull null
                }
                val continuityPenalty = continuityAlong?.let { priorAlong ->
                    path.alongSeparation(start.alongMeters, priorAlong) * CONTINUITY_SCORE_WEIGHT
                } ?: 0.0
                VehicleRouteMotion(
                    path = path,
                    startAlongMeters = start.alongMeters,
                    deltaMeters = delta,
                    score = start.distanceMeters + end.distanceMeters +
                        abs(abs(delta) - directDistance) * MOVEMENT_SCORE_WEIGHT + continuityPenalty,
                )
            }
        }.minByOrNull(VehicleRouteMotion::score)
    }
}

internal fun projectOnSegment(
    target: GeoPoint,
    start: GeoPoint,
    end: GeoPoint,
    startAlongMeters: Double = 0.0,
    endAlongMeters: Double = startAlongMeters,
): VehicleRouteProjection? {
    val latitudeScale = METERS_PER_LATITUDE_DEGREE
    val longitudeScale = latitudeScale * cos(target.latitude * PI / 180.0)
    if (abs(longitudeScale) < MIN_LONGITUDE_SCALE) return null
    val startX = (start.longitude - target.longitude) * longitudeScale
    val startY = (start.latitude - target.latitude) * latitudeScale
    val endX = (end.longitude - target.longitude) * longitudeScale
    val endY = (end.latitude - target.latitude) * latitudeScale
    val dx = endX - startX
    val dy = endY - startY
    val denominator = dx * dx + dy * dy
    if (denominator <= MIN_SEGMENT_METERS * MIN_SEGMENT_METERS) return null
    val fraction = ((-startX * dx - startY * dy) / denominator).coerceIn(0.0, 1.0)
    val projected = interpolate(start, end, fraction)
    return VehicleRouteProjection(
        alongMeters = startAlongMeters + (endAlongMeters - startAlongMeters) * fraction,
        distanceMeters = hypot(startX + dx * fraction, startY + dy * fraction),
        point = projected,
    )
}

private fun interpolate(from: GeoPoint, to: GeoPoint, fraction: Double): GeoPoint = GeoPoint(
    latitude = from.latitude + (to.latitude - from.latitude) * fraction,
    longitude = from.longitude + (to.longitude - from.longitude) * fraction,
)

private fun distanceMeters(from: GeoPoint, to: GeoPoint): Double {
    val latitudeDelta = (to.latitude - from.latitude) * PI / 180.0
    val longitudeDelta = (to.longitude - from.longitude) * PI / 180.0
    val firstLatitude = from.latitude * PI / 180.0
    val secondLatitude = to.latitude * PI / 180.0
    val a = sin(latitudeDelta / 2.0).let { it * it } +
        cos(firstLatitude) * cos(secondLatitude) * sin(longitudeDelta / 2.0).let { it * it }
    return EARTH_RADIUS_METERS * 2.0 * atan2(sqrt(a), sqrt(1.0 - a))
}

internal fun directVehicleTravelBearing(from: GeoPoint, to: GeoPoint): Double? =
    if (distanceMeters(from, to) >= MIN_DIRECT_BEARING_DISTANCE_METERS) bearingDegrees(from, to) else null

private fun bearingDegrees(from: GeoPoint, to: GeoPoint): Double {
    val firstLatitude = from.latitude * PI / 180.0
    val secondLatitude = to.latitude * PI / 180.0
    val longitudeDelta = (to.longitude - from.longitude) * PI / 180.0
    val y = sin(longitudeDelta) * cos(secondLatitude)
    val x = cos(firstLatitude) * sin(secondLatitude) -
        sin(firstLatitude) * cos(secondLatitude) * cos(longitudeDelta)
    return ((atan2(y, x) * 180.0 / PI) % 360.0 + 360.0) % 360.0
}

private fun Double.positiveModulo(divisor: Double): Double = ((this % divisor) + divisor) % divisor

private const val EARTH_RADIUS_METERS = 6_371_008.8
private const val METERS_PER_LATITUDE_DEGREE = 111_320.0
private const val MIN_LONGITUDE_SCALE = 1.0
private const val MIN_SEGMENT_METERS = 0.25
private const val MIN_BEARING_DISTANCE_METERS = 0.1
private const val BEARING_SAMPLE_METERS = 4.0
private const val MIN_PATH_METERS = 1.0
private const val LOOP_CLOSURE_METERS = 50.0
internal const val MAX_PROJECTION_METERS = 120.0
private const val PROJECTION_CANDIDATE_WINDOW_METERS = 20.0
private const val PROJECTION_EQUIVALENT_ALONG_METERS = 50.0
private const val MAX_PROJECTION_CANDIDATES = 8
private const val PATH_AMBIGUITY_METERS = 12.0
private const val MAX_MINIMUM_PATH_MOVEMENT_METERS = 350.0
private const val MAX_PATH_TO_DIRECT_RATIO = 5.0
private const val PATH_DISTANCE_ALLOWANCE_METERS = 80.0
private const val MOVEMENT_SCORE_WEIGHT = 0.25
private const val CONTINUITY_SCORE_WEIGHT = 2.0
private const val MIN_MEANINGFUL_MOVEMENT_METERS = 0.1
private const val MIN_RETAINED_OPPOSITE_EVIDENCE_METERS = 3.0
private const val MIN_OPPOSITE_TRAVEL_METERS = 30.0
private const val MIN_OPPOSITE_OBSERVATIONS = 2
private const val MIN_DIRECT_BEARING_DISTANCE_METERS = 10.0
