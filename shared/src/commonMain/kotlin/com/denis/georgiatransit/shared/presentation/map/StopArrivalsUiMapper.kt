package com.denis.georgiatransit.shared.presentation.map

import com.denis.georgiatransit.shared.domain.model.ArrivalPage
import com.denis.georgiatransit.shared.domain.model.ArrivalSource
import com.denis.georgiatransit.shared.domain.model.RouteId
import com.denis.georgiatransit.shared.domain.model.StopId
import com.denis.georgiatransit.shared.domain.model.TransitLocale
import com.denis.georgiatransit.shared.domain.model.TransitRoute
import com.denis.georgiatransit.shared.domain.model.TransitStop
import com.denis.georgiatransit.shared.domain.repository.TransitFailure
import com.denis.georgiatransit.shared.domain.repository.TransitFreshness
import com.denis.georgiatransit.shared.presentation.ui.RouteSelectionProjection
import com.denis.georgiatransit.shared.presentation.ui.RouteSelectionProjector

import kotlinx.datetime.TimeZone
import kotlinx.datetime.toLocalDateTime

/** Pure, immutable projection of normalized arrival pages and route styles to sheet UI. */
internal class StopArrivalsUiMapper(
    private val stop: TransitStop?,
    private val locale: TransitLocale,
    private val catalogRoutes: List<TransitRoute>,
    private val selection: RouteSelectionProjection,
    private val page: ArrivalPage?,
    private val freshness: TransitFreshness?,
) {
    fun withCurrentArrivalPage(sheet: StopArrivalsSheetUi): StopArrivalsSheetUi = with(sheet) {
        val page = page ?: return@with copy(
            passingRoutes = routeDetailsFor(stop?.routeIds.orEmpty()).badges,
            passingRouteShortNames = routeDetailsFor(stop?.routeIds.orEmpty()).shortNames,
            hasUnavailableRouteDetails = routeDetailsFor(stop?.routeIds.orEmpty()).hasUnavailableDetails,
        )
        val freshness = freshness ?: TransitFreshness.Network
        val updated = withArrivalPage(sheet, page, freshness)
        // Resolving a catalogue label does not erase a separately observed arrivals failure.
        return@with if (state is StopArrivalsSheetState.Offline || state is StopArrivalsSheetState.UpstreamError ||
            state is StopArrivalsSheetState.Unavailable
        ) {
            updated.copy(state = state, isStale = isStale, isRefreshing = isRefreshing)
        } else {
            updated.copy(isRefreshing = isRefreshing)
        }
    }

    fun withArrivalPage(
        sheet: StopArrivalsSheetUi,
        page: ArrivalPage,
        freshness: TransitFreshness,
    ): StopArrivalsSheetUi = with(sheet) {
        val stop = stop ?: return@with sheet
        val routesAtStop = stop.routeIds.ifEmpty {
            page.items.filter { it.stopId == stop.id }.map { it.routeId }.distinct()
        }
        val routeDetails = routeDetailsFor(routesAtStop)
        val scheduledBoard = page.items.isNotEmpty() && page.items.all {
            it.source == ArrivalSource.Schedule && (it.scheduledAt != null || it.headwayMinutes != null)
        }
        val pageDetails = if (scheduledBoard) page.scheduledDetails(stop.id, routeDetails.badges) else page.toUiDetails(stop.id)
        val completeDetails = pageDetails.copy(
            hasUnavailableRouteDetails = pageDetails.hasUnavailableRouteDetails || routeDetails.hasUnavailableDetails,
        )
        return@with copy(
            passingRoutes = routeDetails.badges,
            passingRouteShortNames = routeDetails.shortNames,
            hasUnavailableRouteDetails = completeDetails.hasUnavailableRouteDetails,
            rows = completeDetails.rows,
            state = page.stopArrivalsState(completeDetails, freshness),
            pageSource = page.source.toUiSource(),
            isStale = page.stale || freshness == TransitFreshness.StaleOffline,
            isRefreshing = false,
        )
    }

    private fun ArrivalPage.scheduledDetails(stopId: StopId, badges: List<StopRouteBadgeUi>): ArrivalUiDetails {
        val byRoute = items.filter { it.stopId == stopId && !it.cancelled }.groupBy { it.routeId }
        val badgeByRoute = badges.associateBy { it.routeId }
        val zone = TimeZone.of("Asia/Tbilisi")
        val today = observedAt.toLocalDateTime(zone).date
        val rows = (badgeByRoute.keys + byRoute.keys).map { routeId ->
            val departures = byRoute[routeId].orEmpty()
            val badge = badgeByRoute[routeId] ?: routeDetailsFor(listOf(routeId)).badges.singleOrNull()
            val times = departures.mapNotNull { it.scheduledAt }.filter { it >= observedAt }
                .distinct().sorted().take(4).map { instant ->
                    val local = instant.toLocalDateTime(zone)
                    val clock = "${twoDigits(local.hour)}:${twoDigits(local.minute)}"
                    if (local.date == today) clock else "${twoDigits(local.day)}.${twoDigits(local.month.ordinal + 1)} $clock"
                }
            StopArrivalRowUi(
                routeShortName = badge?.routeLabel,
                headsign = "",
                time = StopArrivalTimeUi.Unavailable,
                source = ArrivalSourceUi.Schedule,
                routeId = routeId,
                routeBadge = badge,
                scheduleTimes = times,
                headwayMinutes = if (times.isEmpty()) departures.mapNotNull { it.headwayMinutes }.distinct().singleOrNull() else null,
            )
        }
        return ArrivalUiDetails(rows, rows.any { it.routeBadge == null }, items.any { it.stopId != stopId })
    }

    private fun twoDigits(value: Int) = value.toString().padStart(2, '0')

    /**
     * Primary ordering is earliest known ETA. Equal ETAs retain BFF response order, which is the
     * only provider-semantic tie-breaker available and prevents a synthetic ID sort from jittering.
     */
    private fun ArrivalPage.toUiDetails(selectedStopId: StopId): ArrivalUiDetails {
        var rejectedRows = false
        val indexedRows = items.mapIndexedNotNull { index, arrival ->
            if (arrival.stopId != selectedStopId || arrival.cancelled || arrival.expectedInMinutes?.let { it < 0 } == true) {
                rejectedRows = true
                null
            } else {
                val routeBadge = routeDetailsFor(listOf(arrival.routeId)).badges.singleOrNull()
                val routeShortName = routeBadge?.routeLabel
                val headsign = arrival.headsign.forLocale(locale).trim()
                if (routeShortName == null || headsign.isBlank()) rejectedRows = true
                IndexedArrivalRow(
                    index = index,
                    row = StopArrivalRowUi(
                        routeShortName = routeShortName,
                        headsign = headsign,
                        time = if (arrival.source == ArrivalSource.Schedule && arrival.expectedInMinutes == null) {
                            val minutes = arrival.scheduledAt?.let { (it - observedAt).inWholeMinutes }
                                ?.takeIf { it in 0..1_440 }?.toInt()
                            minutes?.let(StopArrivalTimeUi::Minutes) ?: StopArrivalTimeUi.Unavailable
                        } else {
                            arrival.expectedInMinutes.toUiTime(arrival.source)
                        },
                        source = arrival.source.toUiSource(),
                        routeId = arrival.routeId,
                        routeBadge = routeBadge,
                    ),
                    hasUnavailableRouteDetails = routeShortName == null,
                )
            }
        }
        val ordered = indexedRows.sortedWith(
            compareBy<IndexedArrivalRow> { it.row.time.sortOrder() }.thenBy(IndexedArrivalRow::index),
        )
        return ArrivalUiDetails(
            rows = ordered.map(IndexedArrivalRow::row),
            hasUnavailableRouteDetails = ordered.any(IndexedArrivalRow::hasUnavailableRouteDetails),
            hasRejectedRows = rejectedRows,
        )
    }

    private fun ArrivalPage.stopArrivalsState(
        details: ArrivalUiDetails,
        freshness: TransitFreshness,
    ): StopArrivalsSheetState = when {
        freshness == TransitFreshness.StaleOffline -> StopArrivalsSheetState.Offline
        items.isEmpty() || (details.rows.isEmpty() && !details.hasRejectedRows) -> StopArrivalsSheetState.NoArrivals
        details.hasRejectedRows || details.hasUnavailableRouteDetails -> StopArrivalsSheetState.PartialData
        else -> StopArrivalsSheetState.Ready
    }

    private fun Int?.toUiTime(source: ArrivalSource): StopArrivalTimeUi = when {
        this == null -> StopArrivalTimeUi.Unavailable
        this == 0 && source != ArrivalSource.Schedule -> StopArrivalTimeUi.Arriving
        else -> StopArrivalTimeUi.Minutes(this)
    }

    private fun StopArrivalTimeUi.sortOrder(): Int = when (this) {
        StopArrivalTimeUi.Arriving -> 0
        is StopArrivalTimeUi.Minutes -> value
        StopArrivalTimeUi.Unavailable -> Int.MAX_VALUE
    }

    private fun ArrivalSource.toUiSource(): ArrivalSourceUi = when (this) {
        ArrivalSource.OfficialRealtime -> ArrivalSourceUi.OfficialRealtime
        ArrivalSource.AggregatorRealtime -> ArrivalSourceUi.AggregatorRealtime
        ArrivalSource.Schedule -> ArrivalSourceUi.Schedule
        ArrivalSource.ClientEstimate -> ArrivalSourceUi.Approximate
    }

    fun routeDetailsFor(routeIds: List<RouteId>): RouteDetails {
        val requestedIds = routeIds.toSet()
        val projectedPassingRoutes = RouteSelectionProjector.resolve(catalogRoutes, requestedIds)
        val catalogById = catalogRoutes.associateBy(TransitRoute::id)
        val selectedStyles = selection.byId
        val badges = projectedPassingRoutes.routes.map { passingRoute ->
            val selected = selectedStyles[passingRoute.routeId]
            val styledRoute = selected ?: passingRoute
            StopRouteBadgeUi(
                routeId = passingRoute.routeId,
                routeLabel = styledRoute.displayLabel,
                backgroundArgb = styledRoute.backgroundArgb,
                textArgb = styledRoute.textArgb,
                colorAvailability = styledRoute.colorAvailability,
                isSelected = selected != null,
                mode = catalogById.getValue(passingRoute.routeId).mode,
            )
        }
        return RouteDetails(
            badges = badges,
            shortNames = badges.map(StopRouteBadgeUi::routeLabel),
            hasUnavailableDetails = routeIds.any { it !in catalogById } || badges.size != requestedIds.size,
        )
    }

    companion object {
        fun failureState(failure: TransitFailure): StopArrivalsSheetState = when (failure) {
        is TransitFailure.Transport,
        is TransitFailure.Timeout,
        -> StopArrivalsSheetState.Offline

        is TransitFailure.UpstreamUnavailable,
        is TransitFailure.UpstreamTimeout,
        is TransitFailure.UpstreamBadResponse,
        is TransitFailure.RateLimited,
        is TransitFailure.Internal,
        -> StopArrivalsSheetState.UpstreamError

        else -> StopArrivalsSheetState.Unavailable
    }

    }
}

internal data class RouteDetails(
    val badges: List<StopRouteBadgeUi>,
    val shortNames: List<String>,
    val hasUnavailableDetails: Boolean,
)

internal data class IndexedArrivalRow(
    val index: Int,
    val row: StopArrivalRowUi,
    val hasUnavailableRouteDetails: Boolean,
)

internal data class ArrivalUiDetails(
    val rows: List<StopArrivalRowUi>,
    val hasUnavailableRouteDetails: Boolean,
    val hasRejectedRows: Boolean,
)
