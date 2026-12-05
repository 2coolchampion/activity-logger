package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import java.io.File
import org.json.JSONObject

/** The replacement cache and its outbox never share the original journal's database. */
internal class ReplacementJournal(context: Context) {
    private val root = File(context.noBackupFilesDir, "replacement-journal")
    val waveforms = VoiceWaveforms(File(root, "waveforms"))
    val history = VoiceHistory(MigrationFixtureContext(context, root), waveforms, enableReplacement = true)
    val backup by lazy { ReplacementFixtureBackup(context, root, history, ::enrollment) }
    private val cache = checkNotNull(history.replacementCache)

    init { check(root.isDirectory || root.mkdirs()) }

    fun enrollment() = cache.enrollment()
    fun cursor() = cache.cursor()
    fun join(enrollment: ReplacementEnrollment, snapshot: ReplacementSnapshot, pages: List<ReplacementPage> = emptyList()) =
        history.joinReplacement(enrollment, snapshot, pages)

    fun apply(after: String, page: ReplacementPage, editorBusy: () -> Boolean = { false }): Boolean =
        history.applyReplacementPage(after, page, editorBusy)

    fun pending() = cache.pending()
    fun nextBatch() = cache.nextBatch()
    fun acknowledge(batch: MigrationStageBatch, result: ReplacementBatchOutcome?) = cache.acknowledge(batch, result)
    fun recoveredText() = cache.recoveredText()
    fun conflictedDeletions() = cache.conflictedDeletions()
    fun dismissDeletionConflicts(conflicts: List<ReplacementDeletionConflict>) = cache.dismissDeletionConflicts(conflicts)
    fun close() = history.close()
}

internal sealed interface ReplacementBatchOutcome {
    data class Accepted(val revision: Long) : ReplacementBatchOutcome
    data class Conflict(val revision: Long?) : ReplacementBatchOutcome
    data class Deleted(val revision: Long) : ReplacementBatchOutcome
}

internal data class ReplacementDeletionConflict(val noteId: String, val revision: Long)

internal class ReplacementCache(private val database: () -> SQLiteDatabase) {
    fun initialize(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE IF NOT EXISTS replacement_enrollment (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), origin TEXT NOT NULL, credential TEXT NOT NULL,
            installation_id TEXT NOT NULL, journal_id TEXT NOT NULL, journal_name TEXT NOT NULL,
            cursor TEXT NOT NULL, batch INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0,
            offset INTEGER NOT NULL DEFAULT 0, wire_sequence INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS replacement_revisions (
            id TEXT PRIMARY KEY NOT NULL, revision INTEGER, write_revision INTEGER, retired INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS replacement_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, base_revision INTEGER, deleted INTEGER NOT NULL,
            recovered INTEGER NOT NULL DEFAULT 0
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS replacement_parts (
            sequence INTEGER NOT NULL REFERENCES replacement_events(sequence) ON DELETE CASCADE,
            offset INTEGER NOT NULL, payload TEXT NOT NULL, finished INTEGER NOT NULL, PRIMARY KEY (sequence, offset)
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS replacement_deletion_conflicts (
            note_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL
        )""")
    }

    fun enrollment(): ReplacementEnrollment? = database().rawQuery(
        "SELECT origin, credential, installation_id, journal_id, journal_name FROM replacement_enrollment", null,
    ).use {
        if (!it.moveToFirst()) null else ReplacementEnrollment(
            checkNotNull(FixtureConnection.parse(it.getString(0), it.getString(1))),
            it.getString(2), it.getString(3), it.getString(4),
        )
    }

    fun cursor(): String? = cursor(database())

    private fun cursor(db: SQLiteDatabase): String? =
        db.rawQuery("SELECT cursor FROM replacement_enrollment", null).use { if (it.moveToFirst()) it.getString(0) else null }

    fun recoveryCheckpoint(db: SQLiteDatabase, note: (String) -> TextLog?): EnrolledFixtureCheckpoint? {
        check(db.inTransaction())
        val checkpoint = cursor(db) ?: return null
        val accepted = mutableMapOf<String, TextLog>()
        val retired = mutableSetOf<String>()
        db.rawQuery("""SELECT revisions.id, revisions.retired,
            revisions.revision IS NOT revisions.write_revision OR EXISTS (
                SELECT 1 FROM replacement_events WHERE note_id = revisions.id
            ) FROM replacement_revisions revisions WHERE revisions.revision IS NOT NULL""", null).use { rows ->
            while (rows.moveToNext()) {
                val id = rows.getString(0)
                if (rows.getInt(1) != 0) {
                    retired.add(id)
                } else {
                    // Pending, acknowledged-but-unapplied, and rejected saves may have changed the local row.
                    if (rows.getInt(2) != 0) return null
                    val saved = note(id)?.takeUnless(TextLog::draft) ?: return null
                    accepted[id] = saved.copy(trashedAtMillis = null)
                }
            }
        }
        return EnrolledFixtureCheckpoint(checkpoint, accepted, retired)
    }

    fun install(
        db: SQLiteDatabase,
        enrollment: ReplacementEnrollment,
        snapshot: ReplacementSnapshot,
        pages: List<ReplacementPage>,
        save: (AcceptedText) -> Unit,
    ) {
        check(db.inTransaction() && cursor(db) == null)
        snapshot.notes.forEach { accept(db, it, save, bootstrap = true) }
        pages.forEach { page -> page.notes.forEach { accept(db, it, save, bootstrap = false) } }
        db.insertOrThrow("replacement_enrollment", null, ContentValues().apply {
            put("slot", 1)
            put("origin", enrollment.connection.origin)
            put("credential", enrollment.connection.key)
            put("installation_id", enrollment.installationId)
            put("journal_id", enrollment.journalId)
            put("journal_name", enrollment.journalName)
            put("cursor", pages.lastOrNull()?.cursor ?: snapshot.cursor)
        })
    }

    fun pending(): Boolean = pending(database())

    private fun pending(db: SQLiteDatabase): Boolean = db.rawQuery(
        """SELECT 1 FROM replacement_events WHERE sequence > (SELECT sequence FROM replacement_enrollment)
            AND recovered = 0 LIMIT 1""", null,
    ).use { it.moveToFirst() }

    fun apply(db: SQLiteDatabase, after: String, page: ReplacementPage, save: (AcceptedText) -> Unit): Boolean {
        check(db.inTransaction() && cursor(db) == after)
        if (pending(db)) return false
        page.notes.forEach { accept(db, it, save, bootstrap = false) }
        db.execSQL("UPDATE replacement_enrollment SET cursor = ? WHERE slot = 1", arrayOf(page.cursor))
        return true
    }

    private fun accept(db: SQLiteDatabase, accepted: AcceptedText, save: (AcceptedText) -> Unit, bootstrap: Boolean) {
        val prior = db.rawQuery("SELECT revision, retired FROM replacement_revisions WHERE id = ?", arrayOf(accepted.id)).use {
            if (it.moveToFirst()) it.optionalLong(0) to (it.getInt(1) != 0) else null
        }
        check(bootstrap || (prior?.second != true && accepted.revision == (prior?.first ?: 0) + 1)) {
            "The accepted note differs from the feed checkpoint."
        }
        save(accepted)
        db.execSQL("INSERT OR IGNORE INTO replacement_revisions (id) VALUES (?)", arrayOf(accepted.id))
        db.execSQL("""UPDATE replacement_revisions SET revision = ?, write_revision = max(coalesce(write_revision, 0), ?),
            retired = ? WHERE id = ?""", arrayOf<Any>(accepted.revision, accepted.revision,
                if (accepted.note == null) 1 else 0, accepted.id))
    }

    fun record(db: SQLiteDatabase, id: String, note: MigrationNote?) {
        check(db.inTransaction())
        if (cursor(db) == null) return
        val (revision, retired) = db.rawQuery(
            "SELECT write_revision, retired FROM replacement_revisions WHERE id = ?", arrayOf(id),
        ).use { if (it.moveToFirst()) it.optionalLong(0) to (it.getInt(1) != 0) else null to false }
        if (note == null && (retired || (revision == null && !hasPendingNote(db, id)))) return
        append(db, id, note, revision, recovered = retired)
    }

    fun preserve(db: SQLiteDatabase, note: MigrationNote) {
        check(db.inTransaction())
        append(db, note.log.id, note, revision = null, recovered = true)
    }

    private fun hasPendingNote(db: SQLiteDatabase, id: String): Boolean = db.rawQuery(
        """SELECT 1 FROM replacement_events WHERE sequence > (SELECT sequence FROM replacement_enrollment)
            AND recovered = 0 AND note_id = ? LIMIT 1""", arrayOf(id),
    ).use { it.moveToFirst() }

    private fun append(db: SQLiteDatabase, id: String, note: MigrationNote?, revision: Long?, recovered: Boolean) {
        val sequence = db.insertOrThrow("replacement_events", null, ContentValues().apply {
            put("note_id", id)
            put("base_revision", revision)
            put("deleted", note == null)
            put("recovered", recovered)
        })
        if (note == null) return
        val payload = note.stageJson().toString()
        var offset = 0
        while (offset < payload.length) {
            val end = migrationPartEnd(payload, offset)
            db.insertOrThrow("replacement_parts", null, ContentValues().apply {
                put("sequence", sequence)
                put("offset", offset)
                put("payload", payload.substring(offset, end))
                put("finished", end == payload.length)
            })
            offset = end
        }
    }

    fun nextBatch(): MigrationStageBatch? = nextBatch(database())

    private fun nextBatch(db: SQLiteDatabase): MigrationStageBatch? = db.rawQuery(
        """SELECT state.batch, state.offset, state.wire_sequence, event.note_id, event.base_revision, event.deleted,
            part.payload, part.finished FROM replacement_enrollment state JOIN replacement_events event
            ON event.sequence > state.sequence AND event.recovered = 0 LEFT JOIN replacement_parts part
            ON part.sequence = event.sequence AND part.offset = state.offset ORDER BY event.sequence LIMIT 1""", null,
    ).use { row ->
        if (!row.moveToFirst()) return@use null
        val number = row.getLong(0) + 1
        val deleted = row.getInt(5) != 0
        val body = JSONObject().put("number", number).put("sequence", row.getLong(2) + 1)
            .put("noteId", row.getString(3)).put("baseRevision", row.optionalLong(4) ?: JSONObject.NULL)
            .put("offset", row.getInt(1)).put("part", if (deleted) JSONObject.NULL else checkNotNull(row.getString(6)))
            .put("final", deleted || row.getInt(7) != 0).toString()
        MigrationStageBatch(number, body)
    }

    fun acknowledge(batch: MigrationStageBatch, result: ReplacementBatchOutcome?) {
        val db = database()
        db.stageTransaction {
            check(nextBatch(db) == batch)
            val sent = JSONObject(batch.body)
            val final = sent.getBoolean("final")
            check(final == (result != null))
            if (!final) {
                val offset = sent.getInt("offset") + sent.getString("part").length
                db.execSQL("UPDATE replacement_enrollment SET batch = ?, offset = ? WHERE slot = 1",
                    arrayOf<Any>(batch.number, offset))
                return@stageTransaction
            }
            val sequence = db.rawQuery("""SELECT min(event.sequence) FROM replacement_events event, replacement_enrollment state
                WHERE event.sequence > state.sequence AND event.recovered = 0""", null).use {
                check(it.moveToFirst()); it.getLong(0)
            }
            val id = sent.getString("noteId")
            when (val outcome = checkNotNull(result)) {
                is ReplacementBatchOutcome.Accepted -> {
                    db.execSQL("INSERT OR IGNORE INTO replacement_revisions (id) VALUES (?)", arrayOf(id))
                    db.execSQL("UPDATE replacement_revisions SET write_revision = ? WHERE id = ?", arrayOf(outcome.revision, id))
                    db.execSQL("""UPDATE replacement_events SET base_revision = ?
                        WHERE sequence > ? AND note_id = ? AND recovered = 0""", arrayOf(outcome.revision, sequence, id))
                    db.delete("replacement_events", "sequence = ?", arrayOf(sequence.toString()))
                }
                is ReplacementBatchOutcome.Conflict, is ReplacementBatchOutcome.Deleted -> {
                    if (sent.isNull("part")) {
                        if (outcome is ReplacementBatchOutcome.Conflict && outcome.revision != null) {
                            db.execSQL("INSERT OR REPLACE INTO replacement_deletion_conflicts (note_id, revision) VALUES (?, ?)",
                                arrayOf<Any>(id, outcome.revision))
                        }
                        db.delete("replacement_events", "sequence = ?", arrayOf(sequence.toString()))
                    } else {
                        db.execSQL("UPDATE replacement_events SET recovered = 1 WHERE sequence = ?", arrayOf(sequence))
                    }
                }
            }
            db.execSQL("UPDATE replacement_enrollment SET batch = ?, sequence = ?, offset = 0, wire_sequence = wire_sequence + 1 WHERE slot = 1",
                arrayOf(batch.number, sequence))
        }
    }

    fun conflictedDeletions(): List<ReplacementDeletionConflict> = database().rawQuery(
        "SELECT note_id, revision FROM replacement_deletion_conflicts ORDER BY note_id", null,
    ).use { rows ->
        buildList { while (rows.moveToNext()) add(ReplacementDeletionConflict(rows.getString(0), rows.getLong(1))) }
    }

    fun dismissDeletionConflicts(conflicts: List<ReplacementDeletionConflict>) {
        val db = database()
        db.stageTransaction {
            for (conflict in conflicts) {
                db.delete("replacement_deletion_conflicts", "note_id = ? AND revision = ?",
                    arrayOf(conflict.noteId, conflict.revision.toString()))
            }
        }
    }

    fun recoveredText(): List<String> = database().rawQuery(
        """SELECT part.sequence, part.payload FROM replacement_parts part JOIN replacement_events event
            ON part.sequence = event.sequence WHERE event.recovered = 1 ORDER BY part.sequence DESC, part.offset""", null,
    ).use {
        buildList {
            var sequence: Long? = null
            val note = StringBuilder()
            while (it.moveToNext()) {
                if (sequence != it.getLong(0)) {
                    if (note.isNotEmpty()) add(JSONObject(note.toString()).getString("text"))
                    note.clear()
                    sequence = it.getLong(0)
                }
                note.append(it.getString(1))
            }
            if (note.isNotEmpty()) add(JSONObject(note.toString()).getString("text"))
        }
    }

    private fun android.database.Cursor.optionalLong(column: Int): Long? = if (isNull(column)) null else getLong(column)
}
