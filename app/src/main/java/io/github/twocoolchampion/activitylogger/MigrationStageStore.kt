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
    val stopping: MigrationStageStop?,
) {
    val manifest
        get() = verified?.manifest
}

internal data class MigrationActivation(
    val checkpoint: MigrationStageCheckpoint,
    val cursor: String?,
)

internal data class MigrationStageBatch(val number: Long, val body: String)

internal data class MigrationStageCheckpoint(
    val through: Long,
    val sequence: Long,
    val manifest: String,
)

internal enum class MigrationStageStop {
    PAUSED,
    CANCEL_PENDING,
    ROLLBACK_PENDING,
    CANCELLED,
    ROLLED_BACK,
    DEVICE_REMOVED;

    val awaitsConfirmation
        get() = this == CANCEL_PENDING || this == ROLLBACK_PENDING
}

internal data class MigrationRollbackReceipt(val through: Long, val cursor: String)

/** Journal mutations and resumable outbox inserts share one transaction. */
internal class MigrationStageStore(private val writableDatabase: () -> SQLiteDatabase) {
    private data class Session(
        val id: String,
        val connection: CloudSyncConnection,
        val batches: Long,
        val sequence: Long,
        val offset: Int,
        val manifest: String?,
    )

    fun initialize(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_session (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL, origin TEXT NOT NULL, credential TEXT NOT NULL,
            batches INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0,
            pending TEXT, manifest TEXT
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_events (
            sequence INTEGER PRIMARY KEY, note_id TEXT NOT NULL, deleted INTEGER NOT NULL, base_revision INTEGER
        )"""
        )
        ensureColumn(db, "migration_stage_events", "base_revision", "INTEGER")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_activation (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), through_batch INTEGER NOT NULL,
            through_event INTEGER NOT NULL, manifest TEXT NOT NULL, cursor TEXT
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_recovery (
            sequence INTEGER PRIMARY KEY REFERENCES migration_stage_events(sequence),
            deleted_revision INTEGER NOT NULL
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_conflicts (
            sequence INTEGER PRIMARY KEY REFERENCES migration_stage_events(sequence),
            conflict_revision INTEGER NOT NULL
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_pulled_conflicts (
            id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL,
            revision INTEGER NOT NULL, text TEXT NOT NULL
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_parts (
            sequence INTEGER NOT NULL REFERENCES migration_stage_events(sequence), offset INTEGER NOT NULL,
            payload TEXT NOT NULL, finished INTEGER NOT NULL, PRIMARY KEY (sequence, offset)
        )"""
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS migration_stage_stop (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), state TEXT NOT NULL,
            through_batch INTEGER, through_event INTEGER, cursor TEXT, local_manifest TEXT
        )"""
        )
    }

    fun start(
        db: SQLiteDatabase,
        connection: CloudSyncConnection,
        notes: List<MigrationNote>,
        sessionId: String = UUID.randomUUID().toString(),
    ) {
        check(db.inTransaction())
        check(session(db) == null) { "Resume the existing private upload." }
        check(stop(db) == null || stop(db) == MigrationStageStop.CANCELLED)
        db.delete("migration_stage_stop", "slot = 1", null)
        db.insertOrThrow(
            "migration_stage_session",
            null,
            ContentValues().apply {
                put("slot", 1)
                put("id", sessionId)
                put("origin", connection.origin)
                put("credential", connection.key)
            },
        )
        notes.forEach { append(db, it.log.id, it) }
    }

    fun active(db: SQLiteDatabase): Boolean =
        db.rawQuery(
                """SELECT 1 FROM migration_stage_session
        WHERE NOT EXISTS (SELECT 1 FROM migration_stage_stop WHERE state IN ('ROLLED_BACK', 'DEVICE_REMOVED'))""",
                null,
            )
            .use { it.moveToFirst() }

    fun hasRecordedDeletion(db: SQLiteDatabase, id: String): Boolean =
        db.rawQuery(
                "SELECT 1 FROM migration_stage_events WHERE note_id = ? AND deleted = 1 LIMIT 1",
                arrayOf(id),
            )
            .use { it.moveToFirst() }

    fun hasPendingEvent(db: SQLiteDatabase, noteId: String): Boolean {
        val state = session(db) ?: return false
        return db.rawQuery(
                "SELECT 1 FROM migration_stage_events WHERE sequence > ? AND note_id = ? LIMIT 1",
                arrayOf(state.sequence.toString(), noteId),
            )
            .use { it.moveToFirst() }
    }

    /** Only an unbroken chain of successful local acknowledgments can advance an editor's base. */
    fun hasAcknowledgedRevisions(
        db: SQLiteDatabase,
        noteId: String,
        from: Long,
        to: Long,
    ): Boolean {
        if (from >= to) return false
        return db.rawQuery(
                """SELECT count(DISTINCT event.base_revision) FROM migration_stage_events event
               WHERE event.note_id = ? AND event.deleted = 0 AND event.base_revision >= ? AND event.base_revision < ?
                 AND event.sequence > (SELECT through_event FROM migration_stage_activation WHERE slot = 1)
                 AND event.sequence <= (SELECT sequence FROM migration_stage_session WHERE slot = 1)
                 AND NOT EXISTS (SELECT 1 FROM migration_stage_conflicts WHERE sequence = event.sequence)
                 AND NOT EXISTS (SELECT 1 FROM migration_stage_recovery WHERE sequence = event.sequence)""",
                arrayOf(noteId, from.toString(), to.toString()),
            )
            .use { rows -> rows.moveToFirst() && rows.getLong(0) == to - from }
    }

    fun recordPulledConflict(
        db: SQLiteDatabase,
        noteId: String,
        revision: Long,
        localText: String,
    ) {
        check(db.inTransaction())
        db.insertOrThrow(
            "migration_stage_pulled_conflicts",
            null,
            ContentValues().apply {
                put("note_id", noteId)
                put("revision", revision)
                put("text", localText)
            },
        )
    }

    fun record(
        db: SQLiteDatabase,
        id: String,
        note: MigrationNote?,
        baseRevision: Long? = note?.log?.syncedRevision,
    ) {
        check(db.inTransaction())
        append(db, id, note, baseRevision)
        db.execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
    }

    fun status(): MigrationStageStatus? {
        val db = writableDatabase()
        return db.stageTransaction {
            val stopping = stop(db)
            val state = session(db)
            if (state != null) {
                val recovered =
                    db.rawQuery(
                            """SELECT 1 FROM migration_stage_recovery
                    UNION ALL SELECT 1 FROM migration_stage_conflicts conflict WHERE EXISTS
                    (SELECT 1 FROM migration_stage_parts WHERE sequence = conflict.sequence)
                    UNION ALL SELECT 1 FROM migration_stage_pulled_conflicts LIMIT 1""",
                            null,
                        )
                        .use { it.moveToFirst() }
                MigrationStageStatus(
                    state.batches,
                    state.sequence != lastSequence(db),
                    verified(state),
                    activation(db),
                    recovered,
                    stopping,
                )
            } else if (stopping == MigrationStageStop.CANCELLED) {
                MigrationStageStatus(0, false, null, null, false, stopping)
            } else null
        }
    }

    fun pause() {
        val db = writableDatabase()
        db.stageTransaction {
            check(session(db) != null && activation(db) == null)
            if (stop(db) == null) setStop(db, MigrationStageStop.PAUSED)
        }
    }

    fun resumeStaging() {
        val db = writableDatabase()
        db.stageTransaction {
            check(activation(db) == null)
            when (stop(db)) {
                MigrationStageStop.PAUSED -> db.delete("migration_stage_stop", "slot = 1", null)
                null -> Unit
                else -> error("The private upload is closing.")
            }
        }
    }

    fun requestStop(action: MigrationStageStop) {
        val db = writableDatabase()
        db.stageTransaction {
            check(session(db) != null)
            val stopping = stop(db)
            if (stopping == action) return@stageTransaction
            val activated = activation(db)
            when (action) {
                MigrationStageStop.CANCEL_PENDING ->
                    check(
                        activated == null &&
                            (stopping == null || stopping == MigrationStageStop.PAUSED)
                    )
                MigrationStageStop.ROLLBACK_PENDING ->
                    check(activated?.cursor != null && stopping == null)
                else -> error("Expected a cancellation or rollback request.")
            }
            setStop(db, action)
        }
    }

    fun completeCancellation() {
        val db = writableDatabase()
        db.stageTransaction {
            check(stop(db) == MigrationStageStop.CANCEL_PENDING && activation(db) == null)
            db.delete("migration_stage_parts", null, null)
            db.delete("migration_stage_pulled_conflicts", null, null)
            db.delete("migration_stage_events", null, null)
            db.delete("migration_stage_session", "slot = 1", null)
            setStop(db, MigrationStageStop.CANCELLED)
        }
    }

    fun pendingBatch(): MigrationStageBatch? {
        val db = writableDatabase()
        return db.stageTransaction {
            val state = checkNotNull(session(db))
            pending(db)?.let { MigrationStageBatch(state.batches + 1, it) }
        }
    }

    fun stopRequested(): Boolean = stop(writableDatabase()) != null

    fun recordDeviceRemoval(): Boolean {
        val db = writableDatabase()
        return db.stageTransaction {
            if (session(db) == null) return@stageTransaction false
            setStop(db, MigrationStageStop.DEVICE_REMOVED)
            true
        }
    }

    private fun stop(db: SQLiteDatabase): MigrationStageStop? =
        db.rawQuery("SELECT state FROM migration_stage_stop WHERE slot = 1", null).use {
            if (it.moveToFirst()) MigrationStageStop.valueOf(it.getString(0)) else null
        }

    private fun setStop(db: SQLiteDatabase, action: MigrationStageStop) {
        db.execSQL(
            "INSERT OR REPLACE INTO migration_stage_stop (slot, state) VALUES (1, ?)",
            arrayOf(action.name),
        )
    }

    fun confirmActivation(checkpoint: MigrationStageCheckpoint) {
        val db = writableDatabase()
        db.stageTransaction {
            val state = checkNotNull(session(db))
            check(
                stop(db) == null &&
                    verified(state) == checkpoint &&
                    lastSequence(db) == checkpoint.sequence
            ) {
                "Saved notes changed. Verify the private stage again before activating."
            }
            db.insertOrThrow(
                "migration_stage_activation",
                null,
                ContentValues().apply {
                    put("slot", 1)
                    put("through_batch", checkpoint.through)
                    put("through_event", checkpoint.sequence)
                    put("manifest", checkpoint.manifest)
                },
            )
        }
    }

    fun recordActivation(checkpoint: MigrationStageCheckpoint, cursor: String) {
        val db = writableDatabase()
        db.stageTransaction {
            val activation = checkNotNull(activation(db))
            check(
                activation.checkpoint == checkpoint &&
                    (activation.cursor == null || activation.cursor == cursor)
            )
            db.execSQL(
                "UPDATE migration_stage_activation SET cursor = ? WHERE slot = 1",
                arrayOf(cursor),
            )
        }
    }

    fun advanceCursor(db: SQLiteDatabase, expectedCursor: String?, nextCursor: String) {
        check(db.inTransaction())
        val activation = checkNotNull(activation(db))
        check(activation.cursor == expectedCursor) { "Cloud sync cursor changed concurrently." }
        db.execSQL(
            "UPDATE migration_stage_activation SET cursor = ? WHERE slot = 1",
            arrayOf(nextCursor),
        )
    }

    fun rejectActivation(checkpoint: MigrationStageCheckpoint) {
        val db = writableDatabase()
        db.stageTransaction {
            check(activation(db) == MigrationActivation(checkpoint, cursor = null))
            db.execSQL("DELETE FROM migration_stage_activation WHERE slot = 1")
            db.execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
        }
    }

    private fun activation(db: SQLiteDatabase): MigrationActivation? =
        db.rawQuery(
                "SELECT through_batch, through_event, manifest, cursor FROM migration_stage_activation WHERE slot = 1",
                null,
            )
            .use {
                if (!it.moveToFirst()) null
                else
                    MigrationActivation(
                        MigrationStageCheckpoint(it.getLong(0), it.getLong(1), it.getString(2)),
                        it.getString(3),
                    )
            }

    private fun verified(state: Session) =
        state.manifest?.let { MigrationStageCheckpoint(state.batches, state.sequence, it) }

    fun client(): MigrationStageClient {
        val state = checkNotNull(session(writableDatabase())) { "Start a private upload first." }
        return MigrationStageClient(state.connection, state.id)
    }

    fun clearVerification() {
        writableDatabase()
            .execSQL("UPDATE migration_stage_session SET manifest = NULL WHERE slot = 1")
    }

    fun nextBatch(): MigrationStageBatch? {
        val db = writableDatabase()
        return db.stageTransaction {
            val state = checkNotNull(session(db))
            if (stop(db) != null) return@stageTransaction null
            pending(db)?.let {
                return@stageTransaction MigrationStageBatch(state.batches + 1, it)
            }
            val sequence = state.sequence + 1
            val isActivated = activation(db) != null
            db.rawQuery(
                    """SELECT event.note_id, event.deleted, part.payload, part.finished, event.base_revision
                FROM migration_stage_events event LEFT JOIN migration_stage_parts part
                ON part.sequence = event.sequence AND part.offset = ?
                WHERE event.sequence = ?""",
                    arrayOf(state.offset.toString(), sequence.toString()),
                )
                .use { row ->
                    if (!row.moveToFirst()) return@stageTransaction null
                    val deleted = row.getInt(1) != 0
                    val payload = if (deleted) null else checkNotNull(row.getString(2))
                    val bodyJson =
                        JSONObject()
                            .put("number", state.batches + 1)
                            .put("sequence", sequence)
                            .put("noteId", row.getString(0))
                            .put("offset", state.offset)
                            .put("part", payload ?: JSONObject.NULL)
                            .put("final", deleted || row.getInt(3) != 0)
                    if (isActivated && !row.isNull(4)) {
                        bodyJson.put("baseRevision", row.getLong(4))
                    }
                    val body = bodyJson.toString()
                    db.execSQL(
                        "UPDATE migration_stage_session SET pending = ? WHERE slot = 1",
                        arrayOf(body),
                    )
                    MigrationStageBatch(state.batches + 1, body)
                }
        }
    }

    fun acknowledge(
        batch: MigrationStageBatch,
        deletedRevision: Long? = null,
        conflictRevision: Long? = null,
    ) {
        val db = writableDatabase()
        db.stageTransaction {
            val state = checkNotNull(session(db))
            if (state.batches >= batch.number) return@stageTransaction
            check(state.batches == batch.number - 1 && pending(db) == batch.body)
            val accepted = JSONObject(batch.body)
            val final = accepted.getBoolean("final")
            check(
                deletedRevision == null ||
                    (final && deletedRevision > 0 && conflictRevision == null)
            )
            check(conflictRevision == null || (final && conflictRevision > 0))
            val offset =
                if (final) 0 else accepted.getInt("offset") + accepted.getString("part").length
            val sequence = if (final) accepted.getLong("sequence") else state.sequence
            if (deletedRevision != null && !accepted.isNull("part")) {
                db.insertOrThrow(
                    "migration_stage_recovery",
                    null,
                    ContentValues().apply {
                        put("sequence", sequence)
                        put("deleted_revision", deletedRevision)
                    },
                )
            }
            if (conflictRevision != null) {
                db.insertOrThrow(
                    "migration_stage_conflicts",
                    null,
                    ContentValues().apply {
                        put("sequence", sequence)
                        put("conflict_revision", conflictRevision)
                    },
                )
            }
            if (
                final &&
                    deletedRevision == null &&
                    conflictRevision == null &&
                    accepted.has("baseRevision") &&
                    !accepted.isNull("baseRevision")
            ) {
                val baseRev = accepted.getLong("baseRevision")
                val nextRev = baseRev + 1
                val noteId = accepted.getString("noteId")
                db.execSQL(
                    "UPDATE migration_stage_events SET base_revision = ? WHERE sequence > ? AND note_id = ? AND base_revision = ?",
                    arrayOf<Any>(nextRev, sequence, noteId, baseRev),
                )
                if (!accepted.isNull("part") && hasTable(db, "text_logs")) {
                    db.execSQL(
                        "UPDATE text_logs SET synced_revision = ? WHERE id = ? AND synced_revision = ?",
                        arrayOf<Any>(nextRev, noteId, baseRev),
                    )
                }
            }
            db.execSQL(
                """UPDATE migration_stage_session SET batches = ?, sequence = ?, offset = ?, pending = NULL
                WHERE slot = 1""",
                arrayOf<Any>(batch.number, sequence, offset),
            )
        }
    }

    fun recoveredEdits(): List<String> {
        val db = writableDatabase()
        val staged =
            db.rawQuery(
                    """SELECT part.sequence, part.payload FROM (
                SELECT sequence FROM migration_stage_recovery UNION ALL SELECT sequence FROM migration_stage_conflicts
                ) recovery
                JOIN migration_stage_parts part ON part.sequence = recovery.sequence
                ORDER BY part.sequence DESC, part.offset""",
                    null,
                )
                .use { rows ->
                    buildList {
                        var sequence: Long? = null
                        val note = StringBuilder()
                        while (rows.moveToNext()) {
                            if (sequence != rows.getLong(0)) {
                                if (note.isNotEmpty())
                                    add(JSONObject(note.toString()).getString("text"))
                                note.clear()
                                sequence = rows.getLong(0)
                            }
                            note.append(rows.getString(1))
                        }
                        if (note.isNotEmpty()) add(JSONObject(note.toString()).getString("text"))
                    }
                }
        val pulled =
            db.rawQuery("SELECT text FROM migration_stage_pulled_conflicts ORDER BY id DESC", null)
                .use { rows -> buildList { while (rows.moveToNext()) add(rows.getString(0)) } }
        return (pulled + staged).distinct()
    }

    fun completeRollback(
        db: SQLiteDatabase,
        receipt: MigrationRollbackReceipt,
        localNotes: List<MigrationNote>,
    ) {
        check(db.inTransaction() && stop(db) == MigrationStageStop.ROLLBACK_PENDING)
        val state = checkNotNull(session(db))
        val activated = checkNotNull(activation(db))
        check(
            activated.cursor != null &&
                state.batches == receipt.through &&
                state.sequence >= activated.checkpoint.sequence
        ) {
            "The fixture write receipts have not been reconciled."
        }
        val beginning = mutableMapOf<String, String?>()
        val accepted = mutableMapOf<String, String?>()
        val current = mutableMapOf<String, String?>()
        val outstanding = StringBuilder()
        val recovered = StringBuilder()
        val recovery =
            db.rawQuery("SELECT sequence, deleted_revision FROM migration_stage_recovery", null)
                .use { rows ->
                    buildMap { while (rows.moveToNext()) put(rows.getLong(0), rows.getLong(1)) }
                        .toMutableMap()
                }
        val conflicts =
            db.rawQuery("SELECT sequence, conflict_revision FROM migration_stage_conflicts", null)
                .use { rows ->
                    buildMap { while (rows.moveToNext()) put(rows.getLong(0), rows.getLong(1)) }
                        .toMutableMap()
                }
        var sequence = 0L
        readJournalEvents(db) { event, id, payload ->
            check(event == ++sequence) { "The local migration journal has a missing change." }
            val digest = payload?.let(::payloadDigest)
            val rejectedAt = recovery.remove(event)
            val conflictedAt = conflicts.remove(event)
            if (event <= activated.checkpoint.sequence) beginning[id] = digest
            current[id] = digest
            when {
                rejectedAt != null -> {
                    check(
                        payload != null &&
                            event in (activated.checkpoint.sequence + 1)..state.sequence
                    )
                    recovered.append("$event $id $rejectedAt $digest\n")
                }
                conflictedAt != null -> {
                    check(event in (activated.checkpoint.sequence + 1)..state.sequence)
                    recovered.append("$event $id conflict $conflictedAt ${digest ?: "deleted"}\n")
                }
                event <= state.sequence -> accepted[id] = digest
                else -> outstanding.append("$event $id ${digest ?: "deleted"}\n")
            }
        }
        check(
            sequence >= state.sequence &&
                recovery.isEmpty() &&
                conflicts.isEmpty() &&
                stageManifest(beginning) == activated.checkpoint.manifest
        ) {
            "The verified activation or recovery records are incomplete on this device."
        }
        val remoteBackedIds =
            localNotes.filter { it.log.syncedRevision != null }.mapTo(mutableSetOf()) { it.log.id }
        val local =
            localNotes
                .filter { it.log.syncedRevision == null }
                .associate { it.log.id to payloadDigest(it.stageJson().toString()) }
        check(local == current.filterValues { it != null }.filterKeys { it !in remoteBackedIds }) {
            "The saved journal differs from its local migration history."
        }
        val manifest =
            payloadDigest(
                buildString {
                    append("return-to-local-v1\n${receipt.cursor}\n${receipt.through}\n$sequence\n")
                    append(
                        "${state.sequence} ${state.offset} ${pending(db)?.let(::payloadDigest).orEmpty()}\n"
                    )
                    append("${stageManifest(accepted)}\n${stageManifest(current)}\n")
                    append(
                        "${payloadDigest(outstanding.toString())}\n${payloadDigest(recovered.toString())}\n"
                    )
                }
            )
        // The verified checkpoint and the switch to local-only saves commit together.
        db.execSQL(
            """UPDATE migration_stage_stop SET state = 'ROLLED_BACK', through_batch = ?,
            through_event = ?, cursor = ?, local_manifest = ? WHERE slot = 1""",
            arrayOf<Any>(receipt.through, sequence, receipt.cursor, manifest),
        )
    }

    private fun readJournalEvents(db: SQLiteDatabase, visit: (Long, String, String?) -> Unit) {
        db.rawQuery(
                """SELECT e.sequence, e.note_id, e.deleted, p.offset, p.payload, p.finished
            FROM migration_stage_events e LEFT JOIN migration_stage_parts p ON p.sequence = e.sequence
            ORDER BY e.sequence, p.offset""",
                null,
            )
            .use { rows ->
                val payload = StringBuilder()
                var unfinished: Long? = null
                while (rows.moveToNext()) {
                    val event = rows.getLong(0)
                    val id = rows.getString(1)
                    check(unfinished == null || unfinished == event)
                    if (rows.getInt(2) != 0) {
                        check(rows.isNull(3) && unfinished == null)
                        visit(event, id, null)
                    } else {
                        check(!rows.isNull(3) && rows.getInt(3) == payload.length)
                        payload.append(rows.getString(4))
                        unfinished = event
                        if (rows.getInt(5) != 0) {
                            visit(event, id, payload.toString())
                            payload.clear()
                            unfinished = null
                        }
                    }
                }
                check(unfinished == null) { "A local migration change has missing text." }
            }
    }

    fun checkpoint(
        db: SQLiteDatabase,
        localNotes: () -> List<MigrationNote>,
    ): MigrationStageCheckpoint? {
        check(db.inTransaction())
        val state = checkNotNull(session(db))
        if (state.sequence != lastSequence(db) || state.offset != 0) return null
        val notes = localNotes().associate { it.log.id to payloadDigest(it.stageJson().toString()) }
        val deleted =
            db.rawQuery(
                    "SELECT DISTINCT note_id FROM migration_stage_events WHERE deleted = 1",
                    null,
                )
                .use { rows -> buildSet { while (rows.moveToNext()) add(rows.getString(0)) } }
        return MigrationStageCheckpoint(
            state.batches,
            state.sequence,
            stageManifest(deleted.associateWith { null } + notes),
        )
    }

    fun recordVerification(checkpoint: MigrationStageCheckpoint): Boolean {
        val db = writableDatabase()
        return db.stageTransaction {
            val state = checkNotNull(session(db))
            if (
                stop(db) != null ||
                    state.batches != checkpoint.through ||
                    lastSequence(db) != checkpoint.sequence
            ) {
                return@stageTransaction false
            }
            db.execSQL(
                "UPDATE migration_stage_session SET manifest = ? WHERE slot = 1",
                arrayOf(checkpoint.manifest),
            )
            true
        }
    }

    private fun append(
        db: SQLiteDatabase,
        id: String,
        note: MigrationNote?,
        baseRevision: Long? = note?.log?.syncedRevision,
    ) {
        val sequence =
            db.insertOrThrow(
                "migration_stage_events",
                null,
                ContentValues().apply {
                    put("note_id", id)
                    put("deleted", note == null)
                    if (baseRevision != null) put("base_revision", baseRevision)
                    else putNull("base_revision")
                },
            )
        val payload = note?.stageJson()?.toString() ?: return
        var offset = 0
        while (offset < payload.length) {
            val limit = migrationPartEnd(payload, offset)
            db.insertOrThrow(
                "migration_stage_parts",
                null,
                ContentValues().apply {
                    put("sequence", sequence)
                    put("offset", offset)
                    put("payload", payload.substring(offset, limit))
                    put("finished", limit == payload.length)
                },
            )
            offset = limit
        }
    }

    private fun session(db: SQLiteDatabase): Session? =
        db.rawQuery(
                "SELECT id, origin, credential, batches, sequence, offset, manifest FROM migration_stage_session WHERE slot = 1",
                null,
            )
            .use {
                if (!it.moveToFirst()) null
                else
                    Session(
                        it.getString(0),
                        checkNotNull(CloudSyncConnection.parse(it.getString(1), it.getString(2))),
                        it.getLong(3),
                        it.getLong(4),
                        it.getInt(5),
                        it.getString(6),
                    )
            }

    private fun pending(db: SQLiteDatabase): String? =
        db.rawQuery("SELECT pending FROM migration_stage_session WHERE slot = 1", null).use {
            if (it.moveToFirst()) it.getString(0) else null
        }

    private fun lastSequence(db: SQLiteDatabase): Long =
        db.rawQuery("SELECT coalesce(max(sequence), 0) FROM migration_stage_events", null).use {
            it.moveToFirst()
            it.getLong(0)
        }

    private fun stageManifest(notes: Map<String, String?>): String =
        payloadDigest(
            buildString {
                append("staged-text-v1\n")
                for ((id, digest) in notes.toSortedMap()) {
                    if (digest == null) append("deleted $id\n") else append("note $id $digest\n")
                }
            }
        )

    private fun ensureColumn(db: SQLiteDatabase, table: String, column: String, type: String) {
        val exists =
            db.rawQuery("PRAGMA table_info($table)", null).use { rows ->
                var found = false
                while (rows.moveToNext()) {
                    if (rows.getString(1) == column) {
                        found = true
                        break
                    }
                }
                found
            }
        if (!exists) db.execSQL("ALTER TABLE $table ADD COLUMN $column $type")
    }

    private fun hasTable(db: SQLiteDatabase, table: String): Boolean =
        db.rawQuery(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
                arrayOf(table),
            )
            .use { it.moveToFirst() }

    private fun payloadDigest(body: String): String = sha256(body.byteInputStream())
}

internal fun migrationPartEnd(payload: String, offset: Int): Int {
    val end = minOf(payload.length, offset + 16 * 1024)
    // Keep UTF-16 surrogate pairs together when sending each fragment as UTF-8.
    return if (end < payload.length && payload[end - 1].isHighSurrogate()) end - 1 else end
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
