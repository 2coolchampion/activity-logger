package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.InputStreamReader
import org.json.JSONObject

/** Complete chunks can be reused when a later generation appends edits to a note. */
internal const val EDITS_PER_CHUNK = 512
internal const val MAX_EDIT_CHUNK_BYTES = 8L * 1024 * 1024

internal fun NoteChange.backupJson(): JSONObject = JSONObject()
    .put("sequence", sequence)
    .put("group_id", groupId)
    .put("at_ms", atMillis)
    .put("kind", kind)
    .put("offset_utf16", offset)
    .put("removed", removed)
    .put("inserted", inserted)
    .put("gap_ms", gapMillis ?: JSONObject.NULL)

internal fun <T> writeEditChunks(file: File, changes: List<NoteChange>, store: (File) -> T): List<T> {
    val lines = changes.asSequence().map { (it.backupJson().toString() + "\n").toByteArray() }.iterator()
    var pending = if (lines.hasNext()) lines.next() else null
    return buildList {
        while (pending != null) {
            file.outputStream().buffered().use { output ->
                var size = 0L
                for (index in 0 until EDITS_PER_CHUNK) {
                    val line = pending ?: break
                    check(line.size <= MAX_EDIT_CHUNK_BYTES) { "A note edit exceeds the backup size limit." }
                    if (size + line.size > MAX_EDIT_CHUNK_BYTES) break
                    output.write(line)
                    size += line.size
                    pending = if (lines.hasNext()) lines.next() else null
                }
            }
            add(store(file))
        }
    }
}

internal fun readEditChunk(file: File): List<NoteChange> =
    InputStreamReader(file.inputStream(), Charsets.UTF_8.newDecoder()).buffered().use { input ->
        buildList {
            input.lineSequence().forEach { line ->
                require(size < EDITS_PER_CHUNK) { "A note history chunk has too many edits." }
                val row = JSONObject(line)
                add(NoteChange(
                    sequence = row.getInt("sequence"),
                    groupId = row.getInt("group_id"),
                    atMillis = row.getLong("at_ms"),
                    kind = row.getString("kind"),
                    offset = row.getInt("offset_utf16"),
                    removed = row.getString("removed"),
                    inserted = row.getString("inserted"),
                    gapMillis = if (row.get("gap_ms") == JSONObject.NULL) null else row.getLong("gap_ms"),
                ))
            }
            require(isNotEmpty()) { "A note history chunk is empty." }
        }
    }

/** Replay once before activating the restore to catch a missing or inconsistent edit chain. */
internal fun verifyBackupHistory(log: BackupLog) {
    val content = StringBuilder()
    var previousGroup = 0
    var previousKind = ""
    require(log.changes.isNotEmpty()) { "A note has no edit history." }
    for ((index, change) in log.changes.withIndex()) {
        val sequence = index + 1
        val groupContinues = change.kind == previousKind && change.groupId == previousGroup && previousGroup > 0
        require(change.sequence == sequence && (groupContinues || change.groupId == sequence) && change.atMillis >= 0) {
            "A note has an invalid edit sequence."
        }
        require(when (change.kind) {
            "baseline" -> index == 0 && change.removed.isEmpty() && change.gapMillis == null
            "insert" -> change.inserted.isNotEmpty() && change.removed.isEmpty()
            "delete" -> change.inserted.isEmpty() && change.removed.isNotEmpty()
            "replace" -> change.inserted.isNotEmpty() && change.removed.isNotEmpty() && change.removed != change.inserted
            else -> false
        } && (change.kind == "baseline" || (change.gapMillis ?: 0) > 0)) { "A note contains an invalid edit." }
        require(change.offset in 0..content.length &&
            change.removed.length <= content.length - change.offset &&
            content.isBoundary(change.offset) && content.isBoundary(change.offset + change.removed.length) &&
            change.removed.indices.all { change.removed[it] == content[change.offset + it] }
        ) { "A note edit does not match the text it changes." }
        content.replace(change.offset, change.offset + change.removed.length, change.inserted)
        require(content.length <= MAX_NOTE_UTF8_BYTES) { "A note history exceeds the supported note size." }
        previousGroup = change.groupId
        previousKind = change.kind
    }
    require(content.toString() == log.text && log.changes.last().atMillis == log.updatedAtMillis) {
        "A note's history does not match its saved text or timestamp."
    }
}

private fun StringBuilder.isBoundary(offset: Int): Boolean =
    offset == 0 || offset == length || !(this[offset - 1].isHighSurrogate() && this[offset].isLowSurrogate())
