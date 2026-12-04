package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import java.util.UUID
import org.json.JSONObject

internal data class MigrationStageStatus(
    val batches: Long,
    val pending: Boolean,
    val verified: MigrationStageCheckpoint?,
    val activation: MigrationActivation?,
    val hasRecoveredEdits: Boolean,
) {
    val manifest get() = verified?.manifest
}

internal data class MigrationActivation(val checkpoint: MigrationStageCheckpoint, val cursor: String?)

internal data class MigrationStageBatch(val number: Long, val body: String)

internal data class MigrationStageCheckpoint(val through: Long, val sequence: Long, val manifest: String)

/** Present only in the resumable disposable journal. Journal mutations and outbox inserts share one transaction. */
internal class MigrationStageStore(private val writableDatabase: () -> SQLiteDatabase) {
    private data class Session(
        val id: String,
        val connection: FixtureConnection,
        val batches: Long,
        val sequence: Long,
        val offset: Int,
        val manifest: String?,
    )

    fun initialize(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE IF NOT EXISTS migration_stage_session (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL, origin TEXT NOT NULL, credential TEXT NOT NULL,
            batches INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0,
            pending TEXT, manifest TEXT
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS migration_stage_events (
            sequence INTEGER PRIMARY KEY, note_id TEXT NOT NULL, deleted INTEGER NOT NULL
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS migration_stage_activation (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), through_batch INTEGER NOT NULL,
            through_event INTEGER NOT NULL, manifest TEXT NOT NULL, cursor TEXT
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS migration_stage_recovery (
            sequence INTEGER PRIMARY KEY REFERENCES migration_stage_events(sequence),
            deleted_revision INTEGER NOT NULL
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS migration_stage_parts (
            sequence INTEGER NOT NULL REFERENCES migration_stage_events(sequence), offset INTEGER NOT NULL,
            payload TEXT NOT NULL, finished INTEGER NOT NULL, PRIMARY KEY (sequence, offset)
        )""")
    }

    fun start(db: SQLiteDatabase, connection: FixtureConnection, notes: List<MigrationNote>) {
        check(db.inTransaction())
        check(session(db) == null) { "Resume the existing private upload." }
        db.insertOrThrow("migration_stage_session", null, ContentValues().apply {
            put("slot", 1)
            put("id", UUID.randomUUID().toString())
            put("origin", connection.origin)
            put("credential", connection.key)
        })
        notes.forEach { append(db, it.log.id, it) }
    }

    fun active(db: SQLiteDatabase): Boolean = db.rawQuery("SELECT 1 FROM migration_stage_session", null).use {
        it.moveToFirst()
    }

    fun record(db: SQLiteDatabase, id: String, note: MigrationNote?) {
        check(db.inTransaction())
        append(db, id, note)
        db.execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
    }

    fun status(): MigrationStageStatus? {
        val db = writableDatabase()
        return db.stageTransaction {
            session(db)?.let {
                val recovered = db.rawQuery("SELECT 1 FROM migration_stage_recovery LIMIT 1", null).use { it.moveToFirst() }
                MigrationStageStatus(it.batches, it.sequence != lastSequence(db), verified(it), activation(db), recovered)
            }
        }
    }

    fun confirmActivation(checkpoint: MigrationStageCheckpoint) {
        val db = writableDatabase()
        db.stageTransaction {
            val state = checkNotNull(session(db))
            check(verified(state) == checkpoint && lastSequence(db) == checkpoint.sequence) {
                "Saved notes changed. Verify the private stage again before activating."
            }
            db.insertOrThrow("migration_stage_activation", null, ContentValues().apply {
                put("slot", 1)
                put("through_batch", checkpoint.through)
                put("through_event", checkpoint.sequence)
                put("manifest", checkpoint.manifest)
            })
        }
    }

    fun recordActivation(checkpoint: MigrationStageCheckpoint, cursor: String) {
        val db = writableDatabase()
        db.stageTransaction {
            val activation = checkNotNull(activation(db))
            check(activation.checkpoint == checkpoint && (activation.cursor == null || activation.cursor == cursor))
            db.execSQL("UPDATE migration_stage_activation SET cursor = ? WHERE slot = 1", arrayOf(cursor))
        }
    }

    fun rejectActivation(checkpoint: MigrationStageCheckpoint) {
        val db = writableDatabase()
        db.stageTransaction {
            check(activation(db) == MigrationActivation(checkpoint, cursor = null))
            db.execSQL("DELETE FROM migration_stage_activation WHERE slot = 1")
            db.execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
        }
    }

    private fun activation(db: SQLiteDatabase): MigrationActivation? = db.rawQuery(
        "SELECT through_batch, through_event, manifest, cursor FROM migration_stage_activation WHERE slot = 1", null,
    ).use {
        if (!it.moveToFirst()) null else MigrationActivation(
            MigrationStageCheckpoint(it.getLong(0), it.getLong(1), it.getString(2)), it.getString(3),
        )
    }

    private fun verified(state: Session) = state.manifest?.let { MigrationStageCheckpoint(state.batches, state.sequence, it) }

    fun client(): MigrationStageClient {
        val state = checkNotNull(session(writableDatabase())) { "Start a private upload first." }
        return MigrationStageClient(state.connection, state.id)
    }

    fun clearVerification() {
        writableDatabase().execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
    }

    fun nextBatch(): MigrationStageBatch? {
        val db = writableDatabase()
        return db.stageTransaction {
            val state = checkNotNull(session(db))
            pending(db)?.let { return@stageTransaction MigrationStageBatch(state.batches + 1, it) }
            val sequence = state.sequence + 1
            db.rawQuery("""SELECT event.note_id, event.deleted, part.payload, part.finished
                FROM migration_stage_events event LEFT JOIN migration_stage_parts part
                ON part.sequence = event.sequence AND part.offset = ?
                WHERE event.sequence = ?""", arrayOf(state.offset.toString(), sequence.toString())).use { row ->
                if (!row.moveToFirst()) return@stageTransaction null
                val deleted = row.getInt(1) != 0
                val payload = if (deleted) null else checkNotNull(row.getString(2))
                val body = JSONObject().put("number", state.batches + 1)
                    .put("sequence", sequence).put("noteId", row.getString(0)).put("offset", state.offset)
                    .put("part", payload ?: JSONObject.NULL).put("final", deleted || row.getInt(3) != 0).toString()
                db.execSQL("UPDATE migration_stage_session SET pending = ? WHERE slot = 1", arrayOf(body))
                MigrationStageBatch(state.batches + 1, body)
            }
        }
    }

    fun acknowledge(batch: MigrationStageBatch, deletedRevision: Long? = null) {
        val db = writableDatabase()
        db.stageTransaction {
            val state = checkNotNull(session(db))
            if (state.batches >= batch.number) return@stageTransaction
            check(state.batches == batch.number - 1 && pending(db) == batch.body)
            val accepted = JSONObject(batch.body)
            val final = accepted.getBoolean("final")
            val offset = if (final) 0 else accepted.getInt("offset") + accepted.getString("part").length
            val sequence = if (final) accepted.getLong("sequence") else state.sequence
            if (deletedRevision != null && !accepted.isNull("part")) {
                check(final && deletedRevision > 0)
                db.insertOrThrow("migration_stage_recovery", null, ContentValues().apply {
                    put("sequence", sequence)
                    put("deleted_revision", deletedRevision)
                })
            }
            db.execSQL("""UPDATE migration_stage_session SET batches = ?, sequence = ?, offset = ?, pending = NULL
                WHERE slot = 1""", arrayOf<Any>(batch.number, sequence, offset))
        }
    }

    fun recoveredEdits(): List<String> = writableDatabase().rawQuery(
        """SELECT part.sequence, part.payload FROM migration_stage_recovery recovery
            JOIN migration_stage_parts part ON part.sequence = recovery.sequence
            ORDER BY part.sequence DESC, part.offset""", null,
    ).use { rows ->
        buildList {
            var sequence: Long? = null
            val note = StringBuilder()
            while (rows.moveToNext()) {
                if (sequence != rows.getLong(0)) {
                    if (note.isNotEmpty()) add(JSONObject(note.toString()).getString("text"))
                    note.clear()
                    sequence = rows.getLong(0)
                }
                note.append(rows.getString(1))
            }
            if (note.isNotEmpty()) add(JSONObject(note.toString()).getString("text"))
        }
    }

    fun checkpoint(db: SQLiteDatabase, localNotes: () -> List<MigrationNote>): MigrationStageCheckpoint? {
        check(db.inTransaction())
        val state = checkNotNull(session(db))
        if (state.sequence != lastSequence(db) || state.offset != 0) return null
        val notes = localNotes().associate { it.log.id to it.stageJson().toString() }
        val deleted = db.rawQuery("SELECT DISTINCT note_id FROM migration_stage_events WHERE deleted = 1", null)
            .use { rows -> buildSet { while (rows.moveToNext()) add(rows.getString(0)) } }
        val manifest = buildString {
            append("staged-text-v1\n")
            for (id in (notes.keys + deleted).sorted()) {
                val note = notes[id]
                when (note) {
                    null -> append("deleted $id\n")
                    else -> append("note $id ${sha256(note.byteInputStream())}\n")
                }
            }
        }
        return MigrationStageCheckpoint(state.batches, state.sequence, sha256(manifest.byteInputStream()))
    }

    fun recordVerification(checkpoint: MigrationStageCheckpoint): Boolean {
        val db = writableDatabase()
        return db.stageTransaction {
            val state = checkNotNull(session(db))
            if (state.batches != checkpoint.through || lastSequence(db) != checkpoint.sequence) return@stageTransaction false
            db.execSQL("UPDATE migration_stage_session SET manifest = ? WHERE slot = 1", arrayOf(checkpoint.manifest))
            true
        }
    }

    private fun append(db: SQLiteDatabase, id: String, note: MigrationNote?) {
        val sequence = db.insertOrThrow("migration_stage_events", null, ContentValues().apply {
            put("note_id", id)
            put("deleted", note == null)
        })
        val payload = note?.stageJson()?.toString() ?: return
        var offset = 0
        while (offset < payload.length) {
            val limit = partEnd(payload, offset)
            db.insertOrThrow("migration_stage_parts", null, ContentValues().apply {
                put("sequence", sequence)
                put("offset", offset)
                put("payload", payload.substring(offset, limit))
                put("finished", limit == payload.length)
            })
            offset = limit
        }
    }

    private fun session(db: SQLiteDatabase): Session? = db.rawQuery(
        "SELECT id, origin, credential, batches, sequence, offset, manifest FROM migration_stage_session WHERE slot = 1", null,
    ).use {
        if (!it.moveToFirst()) null else Session(it.getString(0), checkNotNull(FixtureConnection.parse(it.getString(1), it.getString(2))),
            it.getLong(3), it.getLong(4), it.getInt(5), it.getString(6))
    }

    private fun pending(db: SQLiteDatabase): String? = db.rawQuery("SELECT pending FROM migration_stage_session WHERE slot = 1", null)
        .use { if (it.moveToFirst()) it.getString(0) else null }

    private fun lastSequence(db: SQLiteDatabase): Long = db.rawQuery("SELECT coalesce(max(sequence), 0) FROM migration_stage_events", null)
        .use { it.moveToFirst(); it.getLong(0) }

    private fun partEnd(payload: String, offset: Int): Int {
        val end = minOf(payload.length, offset + 16 * 1024)
        // Split on UTF-16 boundaries without turning a surrogate pair into two invalid UTF-8 fragments.
        return if (end < payload.length && payload[end - 1].isHighSurrogate()) end - 1 else end
    }
}

internal inline fun <T> SQLiteDatabase.stageTransaction(action: () -> T): T {
    beginTransaction()
    try {
        val result = action()
        setTransactionSuccessful()
        return result
    } finally {
        endTransaction()
    }
}
