package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

internal class VoiceDatabase(context: Context) :
    SQLiteOpenHelper(context, "activity-logger.db", null, 5) {
    override fun onConfigure(db: SQLiteDatabase) {
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE voice_logs (
                id TEXT PRIMARY KEY NOT NULL,
                started_at INTEGER NOT NULL,
                zone_id TEXT NOT NULL,
                state TEXT NOT NULL,
                duration INTEGER,
                trashed_at INTEGER
            )
            """
                .trimIndent()
        )
        createTextTable(db)
        upgradeNoteHistory(db)
        upgradeNoteProvenance(db)
        upgradeNoteChangeProvenance(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        check(oldVersion in 1..4 && newVersion == 5) {
            "No safe migration from $oldVersion to $newVersion. The existing journal was kept."
        }
        if (oldVersion == 1) createTextTable(db)
        if (oldVersion < 3) upgradeNoteHistory(db)
        if (oldVersion < 4) upgradeNoteProvenance(db)
        if (oldVersion < 5) upgradeNoteChangeProvenance(db)
    }

    private fun upgradeNoteChangeProvenance(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE note_changes ADD COLUMN author_label TEXT")
        db.execSQL("ALTER TABLE note_changes ADD COLUMN author_client TEXT")
        db.execSQL("ALTER TABLE note_changes ADD COLUMN author_connection TEXT")
    }

    private fun upgradeNoteProvenance(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_label TEXT")
        db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_client TEXT")
        db.execSQL("ALTER TABLE text_logs ADD COLUMN created_by_connection TEXT")
        db.execSQL("ALTER TABLE text_logs ADD COLUMN accepted_at_ms INTEGER")
        db.execSQL("ALTER TABLE text_logs ADD COLUMN synced_revision INTEGER")
    }

    private fun upgradeNoteHistory(db: SQLiteDatabase) {
        db.execSQL("ALTER TABLE text_logs ADD COLUMN format_json TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE text_logs ADD COLUMN legacy_updated_at INTEGER NOT NULL DEFAULT 0")
        db.execSQL(
            """
            CREATE TABLE note_changes (
                note_id TEXT NOT NULL REFERENCES text_logs(id) ON DELETE CASCADE,
                sequence INTEGER NOT NULL,
                group_id INTEGER NOT NULL,
                at_ms INTEGER NOT NULL,
                kind TEXT NOT NULL,
                offset INTEGER NOT NULL,
                removed TEXT NOT NULL,
                inserted TEXT NOT NULL,
                gap_ms INTEGER,
                PRIMARY KEY (note_id, sequence)
            )
            """
                .trimIndent()
        )
        db.execSQL("UPDATE text_logs SET legacy_updated_at = 1")
        db.execSQL(
            """INSERT INTO note_changes(note_id, sequence, group_id, at_ms, kind, offset, removed, inserted, gap_ms)
               SELECT id, 1, 1, updated_at, 'baseline', 0, '', text, NULL FROM text_logs"""
        )
        createFeedIndexes(db)
    }

    private fun createTextTable(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE text_logs (
                id TEXT PRIMARY KEY NOT NULL,
                started_at INTEGER NOT NULL,
                zone_id TEXT NOT NULL,
                trashed_at INTEGER,
                text TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                draft INTEGER NOT NULL
            )
            """
                .trimIndent()
        )
    }
}
