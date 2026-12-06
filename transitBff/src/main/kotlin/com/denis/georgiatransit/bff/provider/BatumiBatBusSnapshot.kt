package com.denis.georgiatransit.bff.provider

import java.nio.charset.StandardCharsets
import java.time.Clock
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

internal data class BatBusSnapshot(
    val generation: BatumiLiveGeneration,
    private val sourceUpdatedAt: Instant?,
) {
    fun requireFreshSourceTimestamp(): Instant {
        val updatedAt = sourceUpdatedAt ?: throw ProviderNormalizedSchemaFailure("BatBus update time is missing")
        val age = Duration.between(updatedAt, generation.observedAt)
        if (age.isNegative || age > BatumiGlobalFeedFreshAge) {
            throw ProviderUnavailable("BatBus update time is outside the live window")
        }
        return updatedAt
    }
}

internal suspend fun fetchValidatedBatBusSnapshot(
    client: BatumiAllBusesClient,
    catalog: BatumiCatalog,
    clock: Clock,
): BatBusSnapshot {
    val response = client.getAllBuses()
    val snapshot = BatumiAllBusesParser.parse(response, catalog, clock.instant())
    validateBatumiEtaWorkload(catalog, snapshot.generation.vehiclesByRoute)
    return snapshot
}

internal fun validateBatumiEtaWorkload(catalog: BatumiCatalog, vehicles: Map<String, List<BatumiLiveVehicle>>) {
    validateEtaWorkload(catalog.routes.map { route ->
        vehicles.getValue(route.id).size to catalog.cycle(route.id).chain.size
    })
}

/** Defensive parser for the bulk BatBus live envelope; unknown route keys are ignored. */
internal object BatumiAllBusesParser {
    fun parse(payload: String, catalog: BatumiCatalog, observedAt: Instant): BatBusSnapshot {
        if (payload.toByteArray(StandardCharsets.UTF_8).size > BatumiMaximumBodyBytes) invalid()
        val root = try {
            Json.parseToJsonElement(payload) as? JsonObject ?: invalid()
        } catch (_: Exception) {
            invalid()
        }
        val data = root["data"] as? JsonObject ?: invalid()
        if (data.size > BatumiMaximumRoutes) invalid()
        val normalizedByRaw = catalog.rawRouteIds.entries.associate { (normalized, raw) -> raw to normalized }
        var totalVehicles = 0
        val result = mutableMapOf<String, List<BatumiLiveVehicle>>()
        data.forEach { (rawRouteId, records) ->
            val normalizedRouteId = normalizedByRaw[rawRouteId] ?: return@forEach
            val route = catalog.route(normalizedRouteId)
            val vehicles = BatumiThetaLiveParser.parse(
                payload = JsonObject(mapOf("data" to records)).toString(),
                route = route,
                observedAt = observedAt,
            )
            totalVehicles += vehicles.size
            if (totalVehicles > BatumiMaximumGlobalVehicles) invalid()
            result[normalizedRouteId] = vehicles
        }
        val updatedAt = (root["updatedAt"] as? JsonPrimitive)
            ?.takeUnless { it.isString }
            ?.longOrNull
            ?.let(Instant::ofEpochMilli)
        val vehicles = catalog.routes.associate { route -> route.id to result[route.id].orEmpty() }
        return BatBusSnapshot(BatumiLiveGeneration(BatumiLiveSource.BATBUS, vehicles, observedAt), updatedAt)
    }

    private fun invalid(): Nothing = throw ProviderNormalizedSchemaFailure("Batumi global live schema validation failed")
}
