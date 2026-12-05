package com.denis.georgiatransit.bff.control

import com.denis.georgiatransit.bff.FakeAdapter
import com.denis.georgiatransit.bff.api.CityCapabilities
import com.denis.georgiatransit.bff.api.KnownCityIds
import com.denis.georgiatransit.bff.observability.TelemetryCapability
import com.denis.georgiatransit.bff.provider.ProviderRegistry
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermission
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BatumiRecoveryCapabilityControlTest {
    @Test
    fun `restores both live capabilities durably without editing the operator document or other latches`() =
        withControlFiles { files ->
            val batumi = batumiProductionAdapter()
            val kutaisi = FakeAdapter(city = batumi.city.copy(id = KnownCityIds.Kutaisi))
            val registry = ProviderRegistry(listOf(batumi, kutaisi))
            val document = capabilityDocument(
                revision = "batumi-auto-recovery",
                cityEntries = listOf(
                    cityDocument(
                        cityId = batumi.city.id,
                        availability = batumi.city.availability,
                        capabilityValues = batumi.city.capabilities,
                    ),
                    cityDocument(
                        cityId = kutaisi.city.id,
                        availability = kutaisi.city.availability,
                        capabilityValues = kutaisi.city.capabilities,
                    ),
                ),
            )
            files.writeControl(document)
            val config = files.productionBatumiConfig()
            val audits = mutableListOf<String>()

            RuntimeCapabilityControl(config, registry, audits::add).use { control ->
                control.start()
                control.latchBatumiLiveFeed()
                repeat(3) { control.observeSchemaDrift(KnownCityIds.Kutaisi, TelemetryCapability.ARRIVALS) }
                assertFalse(control.current().batumiCapabilities().vehiclePositions)
                assertFalse(control.current().batumiCapabilities().arrivals)

                control.recoverBatumiLiveFeed(control.current().generation)

                assertTrue(control.current().batumiCapabilities().vehiclePositions)
                assertTrue(control.current().batumiCapabilities().arrivals)
                assertTrue(control.isSchemaInterlocked(KnownCityIds.Kutaisi, TelemetryCapability.ARRIVALS))
                assertEquals("batumi-auto-recovery", control.current().revision)
                assertEquals(document, Files.readString(files.controlPath))
                assertTrue(audits.any { "event=batumi_live_recovered" in it })
            }

            RuntimeCapabilityControl(config, registry, {}).use { restarted ->
                restarted.start()
                assertTrue(restarted.current().batumiCapabilities().vehiclePositions)
                assertTrue(restarted.current().batumiCapabilities().arrivals)
                assertTrue(restarted.isSchemaInterlocked(KnownCityIds.Kutaisi, TelemetryCapability.ARRIVALS))
            }
        }

    @Test
    fun `an operator revision invalidates in-flight evidence and preserves its manual disable`() =
        withControlFiles { files ->
            val batumi = batumiProductionAdapter()
            val registry = ProviderRegistry(listOf(batumi))
            fun document(revision: String, capabilities: CityCapabilities): String = capabilityDocument(
                revision = revision,
                cityEntries = listOf(
                    cityDocument(
                        cityId = batumi.city.id,
                        availability = batumi.city.availability,
                        capabilityValues = capabilities,
                    ),
                ),
            )
            files.writeControl(document("batumi-enabled", batumi.city.capabilities))

            RuntimeCapabilityControl(files.productionBatumiConfig(), registry, {}).use { control ->
                control.start()
                control.latchBatumiLiveFeed()
                val oldGeneration = control.current().generation
                val operatorConfig = document(
                    "batumi-positions-off",
                    batumi.city.capabilities.copy(vehiclePositions = false),
                )
                files.writeControl(operatorConfig)

                control.recoverBatumiLiveFeed(oldGeneration)
                assertFalse(control.current().batumiCapabilities().vehiclePositions)
                assertFalse(control.current().batumiCapabilities().arrivals)

                control.recoverBatumiLiveFeed(control.current().generation)
                assertFalse(control.current().batumiCapabilities().vehiclePositions)
                assertTrue(control.current().batumiCapabilities().arrivals)
                assertTrue(control.isSchemaInterlocked(KnownCityIds.Batumi, TelemetryCapability.VEHICLE_POSITIONS))
                assertEquals(operatorConfig, Files.readString(files.controlPath))
            }
        }

    @Test
    fun `durability failure keeps the live feed blocked for the next attempt`() = withControlFiles { files ->
        val batumi = batumiProductionAdapter()
        files.writeControl(capabilityDocument(
            revision = "batumi-recovery-durability",
            cityEntries = listOf(
                cityDocument(
                    cityId = batumi.city.id,
                    availability = batumi.city.availability,
                    capabilityValues = batumi.city.capabilities,
                ),
            ),
        ))
        val audits = mutableListOf<String>()
        RuntimeCapabilityControl(files.productionBatumiConfig(), ProviderRegistry(listOf(batumi)), audits::add).use { control ->
            control.start()
            control.latchBatumiLiveFeed()
            val blocked = control.current().generation
            val privatePermissions = Files.getPosixFilePermissions(files.stateDirectory)
            Files.setPosixFilePermissions(files.stateDirectory, privatePermissions + PosixFilePermission.GROUP_WRITE)
            try {
                control.recoverBatumiLiveFeed(blocked)
                assertEquals(blocked, control.current().generation)
                assertFalse(control.current().batumiCapabilities().vehiclePositions)
                assertFalse(control.current().batumiCapabilities().arrivals)
                assertTrue(audits.any { "event=batumi_live_recovery_failed" in it })
            } finally {
                Files.setPosixFilePermissions(files.stateDirectory, privatePermissions)
            }

            control.recoverBatumiLiveFeed(blocked)
            assertTrue(control.current().batumiCapabilities().vehiclePositions)
            assertTrue(control.current().batumiCapabilities().arrivals)
        }
    }

    private fun RuntimeCapabilityControl.latchBatumiLiveFeed() {
        repeat(3) {
            observeSchemaDrift(KnownCityIds.Batumi, TelemetryCapability.VEHICLE_POSITIONS)
            observeSchemaDrift(KnownCityIds.Batumi, TelemetryCapability.ARRIVALS)
        }
    }

    private fun EffectiveCapabilitySnapshot.batumiCapabilities(): CityCapabilities = city(KnownCityIds.Batumi).city.capabilities
}
