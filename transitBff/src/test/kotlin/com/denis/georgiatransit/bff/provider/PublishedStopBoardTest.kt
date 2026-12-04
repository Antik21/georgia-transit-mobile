package com.denis.georgiatransit.bff.provider

import com.denis.georgiatransit.bff.provider.timetable.Frequency
import com.denis.georgiatransit.bff.provider.timetable.PublishedTime
import com.denis.georgiatransit.bff.provider.timetable.parsePublishedStop
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PublishedStopBoardTest {
    @Test
    fun nightAtStop1032ReturnsNextFourWithinPublishedWindow() {
        val now = Instant.parse("2026-12-03T21:24:00Z")
        val window = Frequency(2040, PublishedTime("1796352447"), PublishedTime("1796406207"))
        assertEquals(
            listOf("02:47", "03:21", "03:55", "04:29"),
            window.upcoming(now).map { it.toString().substring(11, 16) },
        )
        assertEquals(emptyList(), window.upcoming(Instant.parse("2026-12-04T18:00:00Z")))
    }

    @Test
    fun headwayWithoutFirstDepartureNeverCreatesClockTimes() {
        val window = Frequency(1200)
        assertEquals(20, window.minutes)
        assertEquals(emptyList(), window.upcoming(Instant.EPOCH))
    }

    @Test
    fun aDifferentStopCardIsRejectedBeforeCaching() {
        val page = """<script type="application/json" class="state-view">{"config":{"masstransitStop":{"id":"12","transports":[]}}}</script>"""
        assertEquals("12", parsePublishedStop(page, "12").id)
        assertFailsWith<ProviderBadGateway> { parsePublishedStop(page, "13") }
    }
}
