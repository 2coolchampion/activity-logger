package io.github.twocoolchampion.activitylogger

import java.io.File
import java.io.InputStreamReader
import org.json.JSONObject

/** Complete chunks can be reused when a later generation appends edits to a note. */
internal const val EDITS_PER_CHUNK = 512
internal const val MAX_EDIT_CHUNK_BYTES = 8L * 1024 * 1024

internal fun NoteChange.backupJson(): JSONObject =
    JSONObject()
        .put("sequence", sequence)
        .put("group_id", groupId)
        .put("at_ms", atMillis)
        .put("kind", kind)
        .put("offset_utf16", offset)
        .put("removed", removed)
        .put("inserted", inserted)
        .put("gap_ms", gapMillis ?: JSONObject.NULL)

internal fun JSONObject.backupNoteChange() =
    NoteChange(
        sequence = getInt("sequence"),
        groupId = getInt("group_id"),
        atMillis = getLong("at_ms"),
        kind = getString("kind"),
        offset = getInt("offset_utf16"),
        removed = getString("removed"),
        inserted = getString("inserted"),
        gapMillis = if (get("gap_ms") == JSONObject.NULL) null else getLong("gap_ms"),
    )

internal fun <T> writeEditChunks(
    file: File,
    changes: List<NoteChange>,
    store: (File) -> T,
): List<T> {
    val lines =
        changes.asSequence().map { (it.backupJson().toString() + "\n").toByteArray() }.iterator()
    var pending = if (lines.hasNext()) lines.next() else null
    return buildList {
        while (pending != null) {
            file.outputStream().buffered().use { output ->
                var size = 0L
                for (index in 0 until EDITS_PER_CHUNK) {
                    val line = pending ?: break
                    check(line.size <= MAX_EDIT_CHUNK_BYTES) {
                        "A note edit exceeds the backup size limit."
                    }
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

internal fun visitEditChunk(file: File, visit: (String, NoteChange) -> Unit) {
    var count = 0
    visitBackupEdits(file) { line, change ->
        require(++count <= EDITS_PER_CHUNK) { "A note history chunk has too many edits." }
        visit(line, change)
    }
    require(count > 0) { "A note history chunk is empty." }
}

internal fun visitBackupEdits(file: File, visit: (String, NoteChange) -> Unit) {
    InputStreamReader(file.inputStream(), Charsets.UTF_8.newDecoder()).buffered().useLines { lines
        ->
        lines.forEach { line -> visit(line, JSONObject(line).backupNoteChange()) }
    }
}

internal fun verifyBackupHistory(log: BackupLog) {
    val verifier = BackupHistoryVerifier()
    log.changes.forEach(verifier::append)
    verifier.finish(checkNotNull(log.text), log.updatedAtMillis)
}

/** Replay from the baseline without retaining the edit objects. */
internal class BackupHistoryVerifier {
    private val content = StringBuilder()
    private var nextSequence = 1
    private var previousGroup = 0
    private var previousKind = ""
    private var previousTime = 0L

    fun append(change: NoteChange) {
        val groupContinues =
            change.kind == previousKind && change.groupId == previousGroup && previousGroup > 0
        require(
            change.sequence == nextSequence &&
                (groupContinues || change.groupId == nextSequence) &&
                change.atMillis >= 0
        ) {
            "A note has an invalid edit sequence."
        }
        require(
            when (change.kind) {
                "baseline" ->
                    nextSequence == 1 && change.removed.isEmpty() && change.gapMillis == null
                "insert" -> change.inserted.isNotEmpty() && change.removed.isEmpty()
                "delete" -> change.inserted.isEmpty() && change.removed.isNotEmpty()
                "replace" ->
                    change.inserted.isNotEmpty() &&
                        change.removed.isNotEmpty() &&
                        change.removed != change.inserted
                else -> false
            } && (change.kind == "baseline" || (change.gapMillis ?: 0) > 0)
        ) {
            "A note contains an invalid edit."
        }
        change.applyTo(content)
        require(content.length <= MAX_NOTE_UTF8_BYTES) {
            "A note history exceeds the supported note size."
        }
        previousGroup = change.groupId
        previousKind = change.kind
        previousTime = change.atMillis
        nextSequence++
    }

    /** Return whether the note still has its legacy saved timestamp. */
    fun finish(expectedText: String, updatedAtMillis: Long): Boolean {
        require(nextSequence > 1) { "A note has no edit history." }
        require(expectedText.contentEquals(content) && previousTime == updatedAtMillis) {
            "A note's history does not match its saved text or timestamp."
        }
        return previousKind == "baseline"
    }
}
