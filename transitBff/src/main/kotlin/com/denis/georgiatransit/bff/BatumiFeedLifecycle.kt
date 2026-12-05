package com.denis.georgiatransit.bff

import com.denis.georgiatransit.bff.api.KnownCityIds
import com.denis.georgiatransit.bff.control.RuntimeCapabilityControl
import com.denis.georgiatransit.bff.provider.BatumiThetaTransitProviderAdapter

internal fun BatumiThetaTransitProviderAdapter.startLiveFeed(control: RuntimeCapabilityControl) {
    startGlobalFeed(
        enabled = {
            val capabilities = control.current().cities[KnownCityIds.Batumi]?.city?.capabilities
            capabilities != null && (capabilities.vehiclePositions || capabilities.arrivals)
        },
        onSchemaFailure = { capability -> control.observeSchemaDrift(KnownCityIds.Batumi, capability) },
    )
    control.startBatumiLiveRecovery(::fetchBatBusRecoverySnapshot)
}
