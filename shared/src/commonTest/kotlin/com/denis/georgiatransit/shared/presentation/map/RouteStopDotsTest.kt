package com.denis.georgiatransit.shared.presentation.map

import com.denis.georgiatransit.shared.domain.model.GeoPoint
import com.denis.georgiatransit.shared.domain.model.RouteId
import com.denis.georgiatransit.shared.domain.model.StopId
import com.denis.georgiatransit.shared.domain.repository.TransitFreshness
import kotlinx.collections.immutable.persistentListOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class RouteStopDotsTest {
    @Test
    fun dotSnapsToServingRouteAndFollowsTheTopLineOnOverlap() {
        val stop = GeoPoint(41.621, 41.591)
        val serving = RouteId("serving")
        val shared = RouteId("shared")
        val markers = persistentListOf(MapStopMarker(
            StopId("stop"), stop, routeHighlight = StopRouteHighlightUi(matchingRouteIds = listOf(serving, shared)),
        ))
        fun line(id: RouteId, lat: Double, color: Long) = MapPolyline(
            id, null, listOf(GeoPoint(lat, 41.590), GeoPoint(lat, 41.592)), color, TransitFreshness.Network,
        )
        val red = line(serving, 41.6208, 0xFFFF0000)
        val blue = red.copy(routeId = shared, routeColorArgb = 0xFF0000FF)
        val unrelated = line(RouteId("other"), stop.latitude, 0xFF000000)
        val dots = RouteStopDots()
        val geometry = RouteGeometrySnapshot(polylines = persistentListOf(red, blue, unrelated))
        val projected = dots.project(markers, geometry).single()
        val snapped = GeoPoint(41.6208, stop.longitude)
        assertEquals(stop, projected.position)
        assertEquals(RouteStopDot(snapped, blue.routeColorArgb), projected.routeDot)
        val focusLine = line(serving, 41.62075, red.routeColorArgb).copy(isEmphasized = true)
        val focused = geometry.copy(polylines = persistentListOf(focusLine, blue), polylineSourceRevision = 1)
        assertEquals(RouteStopDot(GeoPoint(41.62075, stop.longitude), red.routeColorArgb), dots.project(markers, focused).single().routeDot)
        val removed = geometry.copy(polylines = persistentListOf(unrelated), polylineSourceRevision = 2)
        assertNull(dots.project(markers, removed).single().routeDot)
    }
}
