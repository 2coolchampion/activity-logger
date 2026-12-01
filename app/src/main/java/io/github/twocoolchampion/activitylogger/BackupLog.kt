package io.github.twocoolchampion.activitylogger

/** Portable metadata for one raw log. A voice log has a duration and a sibling id.m4a file. */
internal data class BackupLog(
    val id: String,
    val startedAtMillis: Long,
    val zoneId: String,
    val durationMillis: Long? = null,
    val interrupted: Boolean = false,
    val text: String? = null,
    val updatedAtMillis: Long = startedAtMillis,
    val formatJson: String = "",
    val changes: List<NoteChange> = emptyList(),
    val draft: Boolean = false,
)
