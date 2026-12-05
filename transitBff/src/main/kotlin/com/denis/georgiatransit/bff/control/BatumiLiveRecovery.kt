package com.denis.georgiatransit.bff.control

import com.denis.georgiatransit.bff.provider.ProviderFailure
import java.time.Instant
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.TimeSource
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive

private val RecoveryInterval = 10.minutes

/** Only a new, fully validated pair from the same blocked generation can restore service. */
internal suspend fun runBatumiLiveRecovery(
    blockedGeneration: StateFlow<Long?>,
    fetchFreshTimestamp: suspend () -> Instant,
    recover: (Long) -> Unit,
    timeSource: TimeSource = TimeSource.Monotonic,
) {
    blockedGeneration.collectLatest { generation ->
        if (generation == null) return@collectLatest
        var previous: Instant? = null
        delay(RecoveryInterval)
        while (currentCoroutineContext().isActive) {
            val startedAt = timeSource.markNow()
            val current = fetchFreshTimestampOrNull(fetchFreshTimestamp)
            val first = previous
            previous = if (first == null) current else null
            if (first != null && current != null && current.isAfter(first)) {
                currentCoroutineContext().ensureActive()
                recover(generation)
            }
            delay((RecoveryInterval - startedAt.elapsedNow()).coerceAtLeast(Duration.ZERO))
        }
    }
}

private suspend fun fetchFreshTimestampOrNull(fetchFreshTimestamp: suspend () -> Instant): Instant? = try {
    fetchFreshTimestamp()
} catch (_: ProviderFailure) {
    null
}
