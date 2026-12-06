package com.denis.georgiatransit.bff.provider.timetable

import com.denis.georgiatransit.bff.api.Arrival
import com.denis.georgiatransit.bff.api.ArrivalSource
import com.denis.georgiatransit.bff.api.Route
import com.denis.georgiatransit.bff.api.Stop
import com.denis.georgiatransit.bff.cache.BoundedKeyedTtlCache
import com.denis.georgiatransit.bff.provider.ProviderFailure
import com.denis.georgiatransit.bff.provider.ProviderBadGateway
import com.denis.georgiatransit.bff.provider.ProviderRateLimited
import com.denis.georgiatransit.bff.provider.ProviderUnavailable
import com.denis.georgiatransit.bff.provider.RealtimeArrivals
import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.utils.io.readAvailable
import java.io.ByteArrayOutputStream
import java.nio.file.Path
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlin.time.Duration.Companion.minutes

internal enum class BoardCity(val region: String) {
    Batumi("10278/batumi"), Borjomi("155447/borjomi"), Zugdidi("122069/zugdidi"),
}

internal class PublishedStopBoard(private val city: BoardCity, storage: Path? = null) : AutoCloseable {
    private val archive = storage?.let { StopTimetableArchive(it.resolve(city.name.lowercase())) }
    private val client = HttpClient(CIO) {
        followRedirects = false
        install(HttpTimeout) { requestTimeoutMillis = 5000 }
    }
    private val cache = BoundedKeyedTtlCache<String, SavedTimetable>(5.minutes, 2048)
    private val requests = Semaphore(3)

    suspend fun arrivals(stop: Stop, routes: List<Route>, limit: Int, id: String = stop.code): RealtimeArrivals {
        require(id.matches(Regex("[0-9]+")))
        val card = cache.getOrLoad(id) {
            val previous = archive?.read(id)
            if (previous != null && previous.savedAt > Instant.now().minusSeconds(300).epochSecond) {
                previous
            } else {
                try {
                    SavedTimetable(Instant.now().epochSecond, fetch(id)).also { archive?.save(it) }
                } catch (failure: ProviderFailure) {
                    previous?.validFallback() ?: throw failure
                } catch (failure: java.io.IOException) {
                    previous?.validFallback() ?: throw ProviderUnavailable("Stop timetable is unavailable")
                }
            }
        }
        val now = Instant.now()
        return card.stop.board(stop, routes, limit, now, city).copy(stale = card.savedAt < now.minusSeconds(600).epochSecond)
    }

    private suspend fun fetch(id: String): PublishedStop =
        requests.withPermit {
            client.prepareGet("https://yandex.com.ge/maps/${city.region}/stops/$id/?tab=timetable").execute { response ->
                when (response.status.value) {
                    200 -> Unit
                    429 -> throw ProviderRateLimited("Stop timetable request limit reached", 60)
                    else -> throw ProviderUnavailable("Stop timetable is unavailable")
                }
                val channel = response.bodyAsChannel()
                val bytes = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val count = channel.readAvailable(buffer, 0, buffer.size)
                    if (count < 0) break
                    if (bytes.size() + count > 2_000_000) throw ProviderBadGateway("Stop card exceeds size limit")
                    bytes.write(buffer, 0, count)
                }
                parsePublishedStop(bytes.toString(Charsets.UTF_8), id)
            }
        }

    override fun close() {
        cache.close()
        client.close()
    }
}

private val json = Json { ignoreUnknownKeys = true }
@Serializable private data class State(val config: CardConfig)
@Serializable private data class CardConfig(val masstransitStop: PublishedStop)

internal fun parsePublishedStop(html: String, id: String): PublishedStop {
    val marker = "<script type=\"application/json\" class=\"state-view\">"
    val start = html.indexOf(marker)
    val end = html.indexOf("</script>", start + marker.length)
    if (start < 0 || end < 0) throw ProviderBadGateway("Missing public stop card")
    val card = try {
        json.decodeFromString<State>(html.substring(start + marker.length, end)).config.masstransitStop
    } catch (failure: IllegalArgumentException) {
        throw ProviderBadGateway("Malformed public stop card")
    }
    if (card.id != id) throw ProviderBadGateway("Mismatched stop card")
    return card
}

@Serializable
internal data class PublishedStop(val id: String, val transports: List<PublishedLine>) {
    fun board(stop: Stop, routes: List<Route>, limit: Int, now: Instant, city: BoardCity): RealtimeArrivals {
        val rows = routes.flatMap { route ->
            val lines = transports.filter { line ->
                line.type == "bus" && if (city == BoardCity.Borjomi) {
                    borjomiLines[route.providerId] == line.lineId
                } else line.name.replace("ა", "A").equals(route.shortName, ignoreCase = true)
            }
            val schedules = lines.flatMap { it.threads }.filterNot { it.noBoarding }.mapNotNull { it.schedule }
            val windows = schedules.flatMap { it.frequencies }.filter { it.end?.instant()?.isBefore(now) != true }
            val times = (schedules.flatMap { it.events }.mapNotNull { it.scheduled?.instant() } +
                windows.flatMap { it.upcoming(now) }).filter { it >= now }.distinct().sorted().take(4)
            val interval = windows.mapNotNull { it.minutes }.distinct().singleOrNull()
            if (times.isEmpty() && interval == null) return@flatMap emptyList()
            times.ifEmpty { listOf(null) }.map { time ->
                Arrival(stopId = stop.id, routeId = route.id, headsign = route.longName, scheduledAt = time?.toString(),
                    realtime = false, cancelled = false, source = ArrivalSource.SCHEDULE, headwayMinutes = interval)
            }
        }
        return RealtimeArrivals(rows.sortedBy { it.scheduledAt ?: "~" }.take(limit), ArrivalSource.SCHEDULE, now, stale = false)
    }
}

// Stable public line IDs from transitBff/data/borjomi/README.md, including the named service.
private val borjomiLines = mapOf("1" to "5347578076", "2" to "5347606126", "3" to "5347579686",
    "4" to "5362468616", "5" to "5362485546")

@Serializable internal data class PublishedLine(val lineId: String, val name: String, val type: String, val threads: List<PublishedThread>)
@Serializable internal data class PublishedThread(val noBoarding: Boolean = false, @SerialName("BriefSchedule") val schedule: PublishedSchedule? = null)
@Serializable internal data class PublishedSchedule(
    @SerialName("Events") val events: List<PublishedEvent> = emptyList(),
    @SerialName("Frequencies") val frequencies: List<Frequency> = emptyList(),
)
@Serializable internal data class PublishedEvent(@SerialName("Scheduled") val scheduled: PublishedTime? = null)
@Serializable internal data class PublishedTime(val value: String) {
    fun instant(): Instant? = value.toLongOrNull()?.takeIf { it in 0..4_102_444_800 }?.let {
        Instant.ofEpochSecond(it).truncatedTo(ChronoUnit.MINUTES)
    }
}
@Serializable internal data class Frequency(val value: Int, val begin: PublishedTime? = null, val end: PublishedTime? = null) {
    val minutes get() = value.takeIf { it in 60..86400 && it % 60 == 0 }?.div(60)
    fun upcoming(now: Instant): List<Instant> {
        val start = begin?.instant() ?: return emptyList()
        val last = end?.instant() ?: return emptyList()
        val step = minutes?.times(60L) ?: return emptyList()
        val elapsed = (now.epochSecond - start.epochSecond).coerceAtLeast(0)
        val first = start.plusSeconds(elapsed / step * step)
        return generateSequence(first) { it.plusSeconds(step) }.dropWhile { it < now }.takeWhile { it <= last }.take(4).toList()
    }
}
