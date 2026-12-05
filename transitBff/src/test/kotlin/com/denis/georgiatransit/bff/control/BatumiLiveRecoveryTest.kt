package com.denis.georgiatransit.bff.control

import com.denis.georgiatransit.bff.provider.ProviderNormalizedSchemaFailure
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class BatumiLiveRecoveryTest {
    @Test
    fun `starts ten minutes after a latch and restores only after confirmation`() = runTest {
        val feed = RecoveryFixture(this, listOf(sample(1), sample(2)))
        advanceTimeBy(900_000)
        assertTrue(feed.attempts.isEmpty())

        feed.generation.value = 3
        runCurrent()
        advanceTimeBy(599_999)
        assertTrue(feed.attempts.isEmpty())
        advanceTimeBy(1)
        runCurrent()
        assertEquals(listOf(1_500_000L), feed.attempts)
        assertTrue(feed.restored.isEmpty())

        advanceTimeBy(600_000)
        runCurrent()
        assertEquals(listOf(1_500_000L, 2_100_000L), feed.attempts)
        assertEquals(listOf(3L), feed.restored)

        advanceTimeBy(1_200_000)
        assertEquals(2, feed.attempts.size)
    }

    @Test
    fun `failed and repeated snapshots never count towards the next attempt`() = runTest {
        val invalid = Result.failure<Instant>(ProviderNormalizedSchemaFailure("Invalid snapshot"))
        val feed = RecoveryFixture(
            this,
            listOf(sample(1), invalid, sample(2), sample(2), sample(3), sample(4)),
        )
        feed.generation.value = 7
        runCurrent()
        advanceTimeBy(3_600_000)
        assertTrue(feed.restored.isEmpty())
        runCurrent()

        assertEquals((1L..6L).map { it * 600_000 }, feed.attempts)
        assertEquals(listOf(7L), feed.restored)
    }

    @Test
    fun `operator disable during a probe cancels confirmation`() = runTest {
        val feed = RecoveryFixture(this, listOf(sample(1), sample(2)))
        feed.generation.value = 2
        runCurrent()
        advanceTimeBy(600_000)
        runCurrent()

        feed.generation.value = null
        runCurrent()
        advanceTimeBy(1_200_000)

        assertEquals(listOf(600_000L), feed.attempts)
        assertTrue(feed.restored.isEmpty())
    }

    private class RecoveryFixture(scope: TestScope, results: List<Result<Instant>>) {
        val generation = MutableStateFlow<Long?>(null)
        val attempts = mutableListOf<Long>()
        val restored = mutableListOf<Long>()

        init {
            val responses = results.iterator()
            scope.backgroundScope.launch {
                runBatumiLiveRecovery(
                    blockedGeneration = generation,
                    fetchFreshTimestamp = {
                        attempts.add(scope.testScheduler.currentTime)
                        responses.next().getOrThrow()
                    },
                    recover = { confirmedGeneration ->
                        restored.add(confirmedGeneration)
                        generation.value = null
                    },
                    timeSource = scope.testScheduler.timeSource,
                )
            }
        }
    }

    private fun sample(offset: Long): Result<Instant> = Result.success(Instant.EPOCH.plusSeconds(offset))
}
