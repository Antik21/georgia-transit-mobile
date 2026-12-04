package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.api.Arrival
import com.denis.georgiatransit.bff.api.ArrivalSource
import com.denis.georgiatransit.bff.api.Stop
import com.denis.georgiatransit.bff.provider.timetable.BoardCity
import com.denis.georgiatransit.bff.provider.timetable.PublishedStopBoard
import kotlinx.serialization.json.Json

// Batumi council resolution 48, annex 2 (M3 routes), average interval in minutes.
// https://www.matsne.gov.ge/ka/document/view/6300573
private val municipalIntervals = mapOf(
    "1" to 10, "1A" to 10, "2" to 26, "2A" to 26, "3" to 14, "4" to 14,
    "6" to 18, "7" to 15, "7A" to 15, "8" to 14, "9" to 17, "10" to 34,
    "10A" to 34, "11" to 12, "12" to 14, "13" to 33, "14" to 13, "15" to 27,
    "16" to 21, "17" to 21, "18" to 60, "19" to 15,
)

internal class BatumiStopTimetables(directory: java.nio.file.Path?) : AutoCloseable {
    private val board = PublishedStopBoard(BoardCity.Batumi, directory)
    private val ids by lazy {
        val input = checkNotNull(javaClass.getResourceAsStream("/transit/batumi/timetable-stop-ids.json"))
        input.bufferedReader().use { Json.decodeFromString<Map<String, String>>(it.readText()) }
    }

    suspend fun forStop(catalog: BatumiCatalog, stop: Stop, limit: Int, emptyBoard: RealtimeArrivals): RealtimeArrivals {
        val intervals = batumiServiceIntervals(catalog, stop, limit, emptyBoard)
        val id = ids[stop.code] ?: return intervals
        val published = try {
            board.arrivals(stop, stop.routeIds.map(catalog::route), limit, id)
        } catch (failure: ProviderFailure) {
            if (intervals.items.isEmpty()) throw failure else return intervals
        } catch (failure: java.io.IOException) {
            if (intervals.items.isEmpty()) throw ProviderUnavailable("Stop timetable unavailable") else return intervals
        }
        val intervalByRoute = intervals.items.associateBy(Arrival::routeId)
        val rows = published.items.map { it.copy(headwayMinutes = intervalByRoute[it.routeId]?.headwayMinutes ?: it.headwayMinutes) }
        val present = rows.mapTo(mutableSetOf(), Arrival::routeId)
        return published.copy(items = (rows + intervals.items.filter { it.routeId !in present }).take(limit))
    }

    override fun close() = board.close()
}

private fun batumiServiceIntervals(
    catalog: BatumiCatalog,
    stop: Stop,
    limit: Int,
    emptyBoard: RealtimeArrivals,
): RealtimeArrivals {
    val rows = stop.routeIds.mapNotNull { id ->
        val route = catalog.route(id)
        val minutes = municipalIntervals[route.shortName.uppercase()] ?: return@mapNotNull null
        Arrival(stopId = stop.id, routeId = id, headsign = route.longName, realtime = false,
            cancelled = false, source = ArrivalSource.SCHEDULE, headwayMinutes = minutes)
    }.take(limit)
    return if (rows.isEmpty()) emptyBoard else emptyBoard.copy(items = rows, source = ArrivalSource.SCHEDULE)
}
