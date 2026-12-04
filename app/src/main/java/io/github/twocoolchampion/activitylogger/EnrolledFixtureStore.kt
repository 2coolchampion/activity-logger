package io.github.twocoolchampion.activitylogger

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase

/** The disposable joined cache records the accepted baseline separately from local editor saves. */
internal class EnrolledFixtureStore {
    fun initialize(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE IF NOT EXISTS enrolled_fixture_checkpoint (
            slot INTEGER PRIMARY KEY CHECK (slot = 1), cursor TEXT NOT NULL
        )""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS enrolled_fixture_notes (
            id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, text TEXT, created_at INTEGER,
            updated_at INTEGER, zone_id TEXT, format_json TEXT, legacy_updated_at INTEGER
        )""")
    }

    fun install(db: SQLiteDatabase, checkpoint: VerifiedFixtureCheckpoint) {
        check(db.inTransaction())
        check(cursor(db) == null) { "This fixture journal is already joined." }
        for ((id, revision, note) in checkpoint.entries) {
            db.insertOrThrow("enrolled_fixture_notes", null, ContentValues().apply {
                put("id", id)
                put("revision", revision)
                note?.log?.let {
                    put("text", it.text)
                    put("created_at", it.startedAtMillis)
                    put("updated_at", it.updatedAtMillis)
                    put("zone_id", it.zoneId)
                    put("format_json", it.formatJson)
                    put("legacy_updated_at", it.legacyUpdatedAt)
                }
            })
        }
        db.insertOrThrow("enrolled_fixture_checkpoint", null, ContentValues().apply {
            put("slot", 1)
            put("cursor", checkpoint.cursor)
        })
    }

    fun cursor(db: SQLiteDatabase): String? =
        db.rawQuery("SELECT cursor FROM enrolled_fixture_checkpoint WHERE slot = 1", null).use { row ->
            if (row.moveToFirst()) row.getString(0) else null
        }

    fun read(db: SQLiteDatabase): EnrolledFixtureCheckpoint? {
        val cursor = cursor(db) ?: return null
        val accepted = mutableMapOf<String, TextLog>()
        val retired = mutableSetOf<String>()
        db.rawQuery("""SELECT id, text, created_at, updated_at, zone_id, format_json, legacy_updated_at
            FROM enrolled_fixture_notes""", null).use { rows ->
            while (rows.moveToNext()) {
                val id = rows.getString(0)
                if (rows.isNull(1)) retired.add(id)
                else accepted[id] = TextLog(
                    id, rows.getLong(2), rows.getString(4), null, rows.getString(1), rows.getLong(3), false,
                    rows.getString(5), rows.getInt(6) != 0,
                )
            }
        }
        return EnrolledFixtureCheckpoint(cursor, accepted, retired)
    }

    fun pendingCount(db: SQLiteDatabase): Int =
        db.rawQuery("SELECT count(*) FROM migration_stage_events", null).use { row ->
            check(row.moveToFirst())
            row.getInt(0)
        }
}
