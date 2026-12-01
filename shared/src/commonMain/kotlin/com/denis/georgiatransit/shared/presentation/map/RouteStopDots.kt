package com.denis.georgiatransit.shared.presentation.map

import com.denis.georgiatransit.shared.domain.model.GeoPoint
import kotlinx.collections.immutable.PersistentList
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.toPersistentList
import kotlin.js.ExperimentalJsExport
import kotlin.js.JsExport

@OptIn(ExperimentalJsExport::class)
@JsExport
object RouteStopStyle {
    const val pinMinZoom = 15.33
    // MapLibre draws the stroke outside the fill. The complete dot is 13.5 points across.
    const val dotRadius = 3.75
    const val dotStrokeWidth = 3.0
}

data class RouteStopDot(val position: GeoPoint, val colorArgb: Long)

/** Keep projection off vehicle animation frames and invalidate it when route geometry changes. */
internal class RouteStopDots {
    private var revision: Long? = null
    private var lastMarkers: List<MapStopMarker>? = null
    private var lastResult = persistentListOf<MapStopMarker>()

    fun project(markers: PersistentList<MapStopMarker>, geometry: RouteGeometrySnapshot): PersistentList<MapStopMarker> {
        if (revision == geometry.polylineSourceRevision && lastMarkers == markers) return lastResult
        revision = geometry.polylineSourceRevision
        lastMarkers = markers
        // The focused layer and then later features are drawn on top. Visit those first
        // so stops on coincident segments keep the colour of the visible route.
        val lines = geometry.polylines.sortedBy(MapPolyline::isEmphasized).asReversed()
        lastResult = if (lines.isEmpty()) markers else markers.map { marker ->
            val dot = marker.nearestDot(lines)
            if (dot == null) marker else marker.copy(routeDot = dot)
        }.toPersistentList()
        return lastResult
    }
}

private fun MapStopMarker.nearestDot(lines: List<MapPolyline>): RouteStopDot? {
    if (routeHighlight.matchingRouteIds.isEmpty()) return null
    var nearest: RouteStopDot? = null
    var nearestIsFocused = false
    var bestDistance = Double.POSITIVE_INFINITY
    for (line in lines) {
        // Shared stops follow the focused route while it has nearby geometry.
        // All its directions sort ahead of the remaining routes.
        if (nearest != null && nearestIsFocused && !line.isEmphasized) break
        if (line.routeId !in routeHighlight.matchingRouteIds) continue
        for (i in 1 until line.points.size) {
            val start = line.points[i - 1]
            val end = line.points[i]
            if (!position.nearSegmentBounds(start, end)) continue
            val candidate = projectOnSegment(position, start, end) ?: continue
            if (candidate.distanceMeters <= MAX_PROJECTION_METERS && candidate.distanceMeters < bestDistance) {
                nearest = RouteStopDot(candidate.point, line.routeColorArgb)
                nearestIsFocused = line.isEmphasized
                bestDistance = candidate.distanceMeters
            }
        }
    }
    return nearest
}

// In Georgia this margin encloses the projection radius even along the longitude axis.
// Reject most segments before calculating the metric projection.
private const val SEARCH_MARGIN_DEGREES = 0.002

private fun GeoPoint.nearSegmentBounds(start: GeoPoint, end: GeoPoint): Boolean =
    latitude >= minOf(start.latitude, end.latitude) - SEARCH_MARGIN_DEGREES &&
        latitude <= maxOf(start.latitude, end.latitude) + SEARCH_MARGIN_DEGREES &&
        longitude >= minOf(start.longitude, end.longitude) - SEARCH_MARGIN_DEGREES &&
        longitude <= maxOf(start.longitude, end.longitude) + SEARCH_MARGIN_DEGREES
