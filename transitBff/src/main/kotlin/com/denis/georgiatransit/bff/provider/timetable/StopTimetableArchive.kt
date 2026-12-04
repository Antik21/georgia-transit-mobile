package com.denis.georgiatransit.bff.provider.timetable

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Store normalized, dated timetables only. The selected stop comes from the server catalog. */
internal class StopTimetableArchive(private val directory: Path) {
    suspend fun read(id: String): SavedTimetable? = withContext(Dispatchers.IO) {
        val path = directory.resolve("$id.json")
        if (!Files.isRegularFile(path) || Files.size(path) > 2_000_000) return@withContext null
        try {
            Json.decodeFromString<SavedTimetable>(Files.readString(path)).takeIf { it.stop.id == id }
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    suspend fun save(record: SavedTimetable) = withContext(Dispatchers.IO) {
        val stop = record.stop
        Files.createDirectories(directory)
        val temporary = Files.createTempFile(directory, stop.id, ".tmp")
        try {
            Files.writeString(temporary, Json.encodeToString(record))
            Files.move(temporary, directory.resolve("${stop.id}.json"),
                StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(temporary)
        }
        Unit
    }
}

@Serializable
internal data class SavedTimetable(val savedAt: Long, val stop: PublishedStop) {
    fun validFallback(): SavedTimetable? = takeIf { savedAt >= Instant.now().minusSeconds(86400).epochSecond }
}
