package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import androidx.core.database.getIntOrNull
import androidx.core.database.getStringOrNull
import org.json.JSONObject
import java.io.File
import java.util.UUID

internal const val FIXTURE_JOURNAL = "synthetic-walk"
internal val fixtureTexts = setOf(
    "Walked 5 minutes.", "Walked 10 minutes.", "Walked 15 minutes.", "Walked 20 minutes.", "Adjusted the rear brake.",
)

internal sealed interface FixtureChange
internal data class FixtureVersion(val noteId: String, val revision: Int, val text: String) : FixtureChange
internal data class FixtureTombstone(val noteId: String, val revision: Int) : FixtureChange
internal data class FixturePage(val changes: List<FixtureChange>, val cursor: String?, val more: Boolean)
internal data class FixtureServerSnapshot(val notes: List<FixtureVersion>, val retired: List<FixtureTombstone>, val cursor: String?)
internal data class FixtureRequest(
    val operationId: String,
    val noteId: String,
    val baseRevision: Int?,
    val text: String,
    val payload: String,
)
internal data class FixtureConflict(val accepted: FixtureVersion?, val incomingText: String)
internal data class FixtureNote(val id: String, val text: String, val revision: Int?, val pending: Boolean, val review: Boolean)
internal sealed interface FixtureOutcome {
    data class Accepted(val note: FixtureVersion) : FixtureOutcome
    data class Conflict(val note: FixtureVersion?, val incomingText: String) : FixtureOutcome
    data class Deleted(val tombstone: FixtureTombstone, val incomingText: String) : FixtureOutcome
}

/** This store is outside the journal and its backup, restore, and selected-copy paths. */
internal class FixtureSyncStore(
    context: Context,
    file: File = defaultFile(context),
) : SQLiteOpenHelper(context, file.absolutePath, null, 3) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE accepted (note_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL)")
        db.execSQL("""CREATE TABLE pending (
            sequence INTEGER PRIMARY KEY, operation_id TEXT UNIQUE NOT NULL, note_id TEXT NOT NULL,
            base_revision INTEGER, text TEXT NOT NULL, wire_payload TEXT
        )""")
        db.execSQL("""CREATE TABLE conflicts (
            operation_id TEXT PRIMARY KEY NOT NULL, note_id TEXT NOT NULL, revision INTEGER,
            accepted_text TEXT, incoming_text TEXT NOT NULL
        )""")
        db.execSQL("""CREATE TABLE checkpoint (
            id INTEGER PRIMARY KEY CHECK(id = 1), cursor TEXT, paused INTEGER NOT NULL, drop_reply INTEGER NOT NULL,
            rejected_sync_version INTEGER
        )""")
        db.execSQL("INSERT INTO checkpoint (id, paused, drop_reply) VALUES (1, 0, 0)")
        createRetiredTable(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        check(oldVersion in 1..2 && newVersion == 3) { "Unsupported synthetic database upgrade $oldVersion to $newVersion" }
        if (oldVersion == 1) createRetiredTable(db)
        db.execSQL("ALTER TABLE checkpoint ADD COLUMN rejected_sync_version INTEGER")
    }

    private fun createRetiredTable(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE retired (note_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL)")
    }

    fun save(noteId: String, text: String, baseRevision: Int?) = transact { db ->
        require(text in fixtureTexts)
        val current = db.rawQuery("SELECT text FROM pending WHERE note_id = ? ORDER BY sequence DESC LIMIT 1", arrayOf(noteId))
            .first { getString(0) }
        if (current != text) {
            db.insertOrThrow("pending", null, ContentValues().apply {
                put("operation_id", UUID.randomUUID().toString())
                put("note_id", noteId)
                put("base_revision", baseRevision)
                put("text", text)
            })
        }
        Unit
    }

    fun nextRequest(): FixtureRequest? = transact { db ->
        val request = db.rawQuery("""
            SELECT operation_id, note_id, base_revision, text, wire_payload FROM pending ORDER BY sequence LIMIT 1
        """, null).first {
            val payload = getStringOrNull(4) ?: JSONObject()
                .put("journalId", FIXTURE_JOURNAL)
                .put("operationId", getString(0)).put("noteId", getString(1))
                .put("baseRevision", getIntOrNull(2) ?: JSONObject.NULL).put("text", getString(3)).toString()
            FixtureRequest(getString(0), getString(1), getIntOrNull(2), getString(3), payload)
        }
        if (request != null) db.execSQL(
            "UPDATE pending SET wire_payload = ? WHERE operation_id = ? AND wire_payload IS NULL",
            arrayOf(request.payload, request.operationId),
        )
        request
    }

    fun finish(request: FixtureRequest, outcome: FixtureOutcome) = transact { db ->
        val present = db.rawQuery("SELECT sequence FROM pending WHERE operation_id = ? AND wire_payload = ?",
            arrayOf(request.operationId, request.payload))
            .first { getLong(0) } ?: return@transact
        val nextBase = when (outcome) {
            is FixtureOutcome.Accepted -> {
                check(outcome.note.noteId == request.noteId && outcome.note.text == request.text)
                db.cache(outcome.note)
                outcome.note.revision
            }
            is FixtureOutcome.Conflict -> {
                check(outcome.incomingText == request.text && (outcome.note == null || outcome.note.noteId == request.noteId))
                if (outcome.note != null) db.cache(outcome.note)
                db.preserve(request, outcome.note)
                request.baseRevision
            }
            is FixtureOutcome.Deleted -> {
                check(outcome.tombstone.noteId == request.noteId && outcome.incomingText == request.text)
                db.retire(outcome.tombstone)
                db.preserve(request, null)
                request.baseRevision
            }
        }
        // A successor authored locally builds on its predecessor only if that edit was accepted.
        db.execSQL("""UPDATE pending SET base_revision = ? WHERE sequence = (
            SELECT min(sequence) FROM pending WHERE note_id = ? AND sequence > ? AND wire_payload IS NULL
        )""", arrayOf<Any?>(nextBase, request.noteId, present))
        db.delete("pending", "operation_id = ?", arrayOf(request.operationId))
        Unit
    }

    fun cursor(): String? = readableDatabase.cursor()

    fun applyPage(after: String?, page: FixturePage) = transact { db ->
        if (db.cursor() != after) return@transact
        page.changes.forEach { change ->
            when (change) {
                is FixtureVersion -> db.cache(change)
                is FixtureTombstone -> db.retire(change)
            }
        }
        db.checkpoint(page.cursor)
    }

    fun applySnapshot(after: String?, snapshot: FixtureServerSnapshot) = transact { db ->
        if (db.cursor() != after) return@transact
        db.delete("accepted", null, null)
        snapshot.retired.forEach { db.retire(it) }
        snapshot.notes.forEach { db.cache(it) }
        db.checkpoint(snapshot.cursor)
    }

    fun notes(): List<FixtureNote> = readableDatabase.rawQuery("""
        WITH ids AS (SELECT note_id FROM accepted UNION SELECT note_id FROM pending UNION SELECT note_id FROM conflicts)
        SELECT ids.note_id, coalesce(p.text, a.text, (SELECT incoming_text FROM conflicts c WHERE c.note_id = ids.note_id LIMIT 1)),
            a.revision, p.operation_id IS NOT NULL, EXISTS (SELECT 1 FROM conflicts c WHERE c.note_id = ids.note_id)
        FROM ids LEFT JOIN accepted a USING (note_id) LEFT JOIN pending p ON p.sequence = (
            SELECT max(sequence) FROM pending WHERE note_id = ids.note_id
        ) WHERE ids.note_id NOT IN (SELECT note_id FROM retired) ORDER BY ids.note_id
    """, null).use { cursor ->
        buildList {
            while (cursor.moveToNext()) add(FixtureNote(cursor.getString(0), cursor.getString(1), cursor.getIntOrNull(2),
                cursor.getInt(3) != 0, cursor.getInt(4) != 0))
        }
    }

    fun conflicts(noteId: String): List<FixtureConflict> = recoveries("note_id = ?", arrayOf(noteId))

    fun deletedRecoveries(): List<FixtureConflict> = recoveries("note_id IN (SELECT note_id FROM retired)", null).asReversed()

    private fun recoveries(where: String, args: Array<String>?): List<FixtureConflict> = readableDatabase.rawQuery("""
        SELECT note_id, revision, accepted_text, incoming_text FROM conflicts WHERE $where ORDER BY rowid
    """, args).use { cursor ->
        buildList {
            while (cursor.moveToNext()) {
                val accepted = cursor.getIntOrNull(1)?.let { FixtureVersion(cursor.getString(0), it, cursor.getString(2)) }
                add(FixtureConflict(accepted, cursor.getString(3)))
            }
        }
    }

    fun rejectedSyncVersion(): Int? = readableDatabase
        .rawQuery("SELECT rejected_sync_version FROM checkpoint WHERE id = 1", null).first { getIntOrNull(0) }

    fun setRejectedSyncVersion(version: Int?) = writableDatabase.execSQL(
        "UPDATE checkpoint SET rejected_sync_version = ? WHERE id = 1", arrayOf(version),
    )

    fun paused(): Boolean = pauseMode() != 0
    fun replyDropped(): Boolean = pauseMode() == 2
    private fun pauseMode(): Int = readableDatabase.rawQuery("SELECT paused FROM checkpoint WHERE id = 1", null).first { getInt(0) }!!
    fun pause(paused: Boolean) = writableDatabase.execSQL("UPDATE checkpoint SET paused = ? WHERE id = 1", arrayOf(if (paused) 1 else 0))
    fun armed(): Boolean = readableDatabase.rawQuery("SELECT drop_reply FROM checkpoint WHERE id = 1", null).first { getInt(0) } == 1
    fun armDrop() = writableDatabase.execSQL("UPDATE checkpoint SET drop_reply = 1 WHERE id = 1")

    fun dropReplyIfArmed(): Boolean = transact { db ->
        val armed = db.rawQuery("SELECT drop_reply FROM checkpoint WHERE id = 1", null).first { getInt(0) } == 1
        if (armed) db.execSQL("UPDATE checkpoint SET drop_reply = 0, paused = 2 WHERE id = 1")
        armed
    }

    private fun SQLiteDatabase.cursor(): String? = rawQuery("SELECT cursor FROM checkpoint WHERE id = 1", null)
        .first { getStringOrNull(0) }

    private fun SQLiteDatabase.checkpoint(cursor: String?) {
        execSQL("UPDATE checkpoint SET cursor = ? WHERE id = 1", arrayOf(cursor))
    }

    private fun SQLiteDatabase.retire(tombstone: FixtureTombstone) {
        insertWithOnConflict("retired", null, ContentValues().apply {
            put("note_id", tombstone.noteId)
            put("revision", tombstone.revision)
        }, SQLiteDatabase.CONFLICT_IGNORE)
        delete("accepted", "note_id = ?", arrayOf(tombstone.noteId))
    }

    private fun SQLiteDatabase.preserve(request: FixtureRequest, accepted: FixtureVersion?) {
        insertOrThrow("conflicts", null, ContentValues().apply {
            put("operation_id", request.operationId)
            put("note_id", request.noteId)
            put("revision", accepted?.revision)
            put("accepted_text", accepted?.text)
            put("incoming_text", request.text)
        })
    }

    private fun SQLiteDatabase.cache(note: FixtureVersion) {
        // A replay can still confirm a write accepted before this note's deletion.
        if (rawQuery("SELECT 1 FROM retired WHERE note_id = ?", arrayOf(note.noteId)).first { getInt(0) } != null) return
        // SQLite UPSERT syntax is unavailable on some supported Android releases.
        val values = ContentValues().apply {
            put("note_id", note.noteId)
            put("revision", note.revision)
            put("text", note.text)
        }
        insertWithOnConflict("accepted", null, values, SQLiteDatabase.CONFLICT_IGNORE)
        update("accepted", values, "note_id = ? AND revision < ?", arrayOf(note.noteId, note.revision.toString()))
    }

    private inline fun <T> transact(block: (SQLiteDatabase) -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        try {
            return block(db).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    private inline fun <T> Cursor.first(read: Cursor.() -> T): T? = use { if (moveToFirst()) read() else null }

    companion object {
        fun defaultFile(context: Context) = File(context.noBackupFilesDir, "synthetic-sync.db")
    }
}
