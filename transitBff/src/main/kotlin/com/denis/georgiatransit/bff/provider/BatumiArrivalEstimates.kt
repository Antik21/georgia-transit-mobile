package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.api.Arrival
import com.denis.georgiatransit.bff.api.ArrivalSource
import java.time.Instant

internal data class BatumiArrivalEstimates(
    val candidates: List<Arrival>,
    /** Drop a previous ETA immediately when the latest direction evidence invalidates it. */
    val directionChecked: Set<String>,
)

/** Stop and route boards use the same vehicle matches as the live journey timetable. */
internal fun estimateBatumiArrivals(
    catalog: BatumiCatalog,
    routeId: String,
    vehicles: List<BatumiLiveVehicle>,
    observedAt: Instant,
    stopId: String? = null,
): BatumiArrivalEstimates {
    val route = catalog.route(routeId)
    val cycle = catalog.cycle(routeId)
    val speed = catalog.movingMetersPerSecond(routeId)
    val targets = if (stopId == null) cycle.chain else listOf(cycle.point(stopId))
    validateEtaWorkload(listOf(vehicles.size to targets.size))
    val directionChecked = mutableSetOf<String>()
    val candidates = buildList {
        for (live in vehicles) {
            val match = projectVehicle(catalog, routeId, cycle, live) ?: continue
            if (match == BatumiVehicleMatch.UncertainDirection || live.vehicle.bearing != null) {
                directionChecked += live.vehicle.id
            }
            if (match !is BatumiVehicleProjection) continue
            for (target in targets) {
                if (!match.canServe(target)) continue
                val distance = forwardCycleDistance(match.alongMeters, target.cumulativeMeters, cycle.totalMeters)
                val minutes = etaMinutes(distance, speed, cycle.stopsBefore(match.alongMeters, distance)) ?: continue
                add(Arrival(
                    stopId = target.stop.id,
                    routeId = routeId,
                    vehicleId = match.vehicleId,
                    headsign = route.longName,
                    expectedAt = observedAt.plusSeconds(minutes * 60L).toString(),
                    expectedInMinutes = minutes,
                    realtime = false,
                    cancelled = false,
                    source = ArrivalSource.CLIENT_ESTIMATE,
                ))
            }
        }
    }
    return BatumiArrivalEstimates(candidates, directionChecked)
}
