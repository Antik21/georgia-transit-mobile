package com.denis.georgiatransit.bff.control

import com.denis.georgiatransit.bff.api.CityCapabilities
import com.denis.georgiatransit.bff.observability.TelemetryCapability
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.time.Instant
import kotlinx.serialization.Serializable

/**
 * Durable schema interlocks. The runtime control authorizes every recovery before changing
 * this overlay, including Batumi's automatic recovery.
 */
internal class SchemaDriftInterlocks(
    private val stateDirectory: Path?,
    private val failureThreshold: Int,
    private val windowSeconds: Long,
) {
    private val lock = Any()
    private val observations = mutableMapOf<SchemaInterlockKey, ArrayDeque<Instant>>()
    private var latches: Map<SchemaInterlockKey, SchemaInterlockLatch> = emptyMap()
    private val statePath: Path? = stateDirectory?.resolve("schema-interlocks.json")

    fun load() = synchronized(lock) {
        val path = statePath ?: return@synchronized
        SecureCapabilityFiles.requirePrivateDirectory(requireNotNull(path.parent))
        if (!Files.exists(path, NOFOLLOW_LINKS)) return@synchronized
        val rawState = SecureCapabilityFiles.readPrivateRegularFile(path, MaximumCapabilityDocumentBytes)
        // Serialized state is operator-impacting durable control data too: reject duplicate
        // member names before kotlinx.serialization can collapse one and silently lose a latch.
        DuplicateJsonKeyDetector(rawState).validate()
        val stored = controlJson.decodeFromString<SchemaInterlockState>(rawState)
        if (stored.latches.size > MaximumSchemaInterlockLatches) invalidControlDocument()
        val loaded = stored.latches.associate { record ->
            val key = SchemaInterlockKey(record.cityId, record.capability.toTelemetryCapabilityOrNull() ?: invalidControlDocument())
            if (!revisionPattern.matches(record.latchedRevision)) invalidControlDocument()
            key to SchemaInterlockLatch(record.latchedRevision)
        }
        if (loaded.size != stored.latches.size) invalidControlDocument()
        latches = loaded.toSortedMap()
    }

    fun observe(cityId: String, capability: TelemetryCapability, revision: String): Boolean = synchronized(lock) {
        val key = SchemaInterlockKey(cityId, capability)
        if (key in latches) return@synchronized false
        val now = Instant.now()
        val timestamps = observations.getOrPut(key, ::ArrayDeque)
        while (timestamps.firstOrNull()?.let { java.time.Duration.between(it, now).seconds >= windowSeconds } == true) {
            timestamps.removeFirst()
        }
        timestamps.addLast(now)
        if (timestamps.size < failureThreshold) return@synchronized false
        val updated = (latches + (key to SchemaInterlockLatch(revision))).toSortedMap()
        persist(updated)
        latches = updated
        observations.remove(key)
        true
    }

    /**
     * Recovery is callable only for a newly accepted control document. Startup restore and
     * historical rollback intentionally retain latches, regardless of acknowledgements they hold.
     */
    fun recoverAcknowledgedOnAcceptedRevision(
        revision: String,
        acknowledgements: List<SchemaInterlockAcknowledgement>,
    ) = synchronized(lock) {
        val acknowledgementKeys = acknowledgements.map { acknowledgement ->
            SchemaInterlockKey(
                acknowledgement.cityId,
                acknowledgement.capability.toTelemetryCapabilityOrNull() ?: invalidControlDocument(),
            )
        }.toSet()
        val updated = latches.filter { (key, latch) ->
            key !in acknowledgementKeys || latch.latchedRevision == revision
        }.toSortedMap()
        replaceLatches(updated)
        Unit
    }

    fun clear(cityId: String, capabilities: Set<TelemetryCapability>): Boolean = synchronized(lock) {
        replaceLatches(latches.filterKeys { it.cityId != cityId || it.capability !in capabilities })
    }

    private fun replaceLatches(updated: Map<SchemaInterlockKey, SchemaInterlockLatch>): Boolean {
        if (updated == latches) return false
        persist(updated)
        latches = updated
        return true
    }

    fun overlay(cities: Map<String, EffectiveCity>): SchemaInterlockOverlay = synchronized(lock) {
        val currentLatches = latches.keys.toSet()
        val overlaidCities = currentLatches.fold(cities) { current, key ->
            val city = current[key.cityId] ?: return@fold current
            current + (key.cityId to city.copy(city = city.city.copy(capabilities = city.city.capabilities.disabled(key.capability))))
        }.toSortedMap()
        SchemaInterlockOverlay(overlaidCities, currentLatches)
    }

    fun isLatched(cityId: String, capability: TelemetryCapability): Boolean = synchronized(lock) {
        SchemaInterlockKey(cityId, capability) in latches
    }

    private fun persist(updated: Map<SchemaInterlockKey, SchemaInterlockLatch>) {
        val path = statePath ?: return
        SecureCapabilityFiles.requirePrivateDirectory(requireNotNull(path.parent))
        SecureCapabilityFiles.atomicWritePrivateFile(
            target = path,
            content = controlJson.encodeToString(
                SchemaInterlockState(
                    latches = updated.entries.map { (key, latch) ->
                        SchemaInterlockRecord(key.cityId, key.capability.wireValue, latch.latchedRevision)
                    },
                ),
            ),
            temporaryPrefix = "schema-interlock-",
        )
    }

    private companion object {
        const val MaximumSchemaInterlockLatches = 64
    }
}

internal data class SchemaInterlockOverlay(
    val cities: Map<String, EffectiveCity>,
    val latches: Set<SchemaInterlockKey>,
)

internal data class SchemaInterlockKey(
    val cityId: String,
    val capability: TelemetryCapability,
) : Comparable<SchemaInterlockKey> {
    override fun compareTo(other: SchemaInterlockKey): Int =
        compareValuesBy(this, other, SchemaInterlockKey::cityId, { it.capability.wireValue })
}

private data class SchemaInterlockLatch(val latchedRevision: String)

@Serializable
private data class SchemaInterlockState(val latches: List<SchemaInterlockRecord>)

@Serializable
private data class SchemaInterlockRecord(
    val cityId: String,
    val capability: String,
    val latchedRevision: String,
)

private fun CityCapabilities.disabled(capability: TelemetryCapability): CityCapabilities = when (capability) {
    TelemetryCapability.ROUTES -> copy(routes = false)
    TelemetryCapability.STOPS -> copy(stops = false)
    TelemetryCapability.ROUTE_GEOMETRY -> copy(routeGeometry = false)
    TelemetryCapability.VEHICLE_POSITIONS -> copy(vehiclePositions = false)
    TelemetryCapability.ARRIVALS -> copy(arrivals = false, officialArrivals = false)
    TelemetryCapability.SCHEDULES -> copy(schedules = false)
    TelemetryCapability.TRIP_PLANNING -> copy(tripPlanning = false)
}
