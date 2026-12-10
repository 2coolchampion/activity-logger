package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class UpgradeRecoveryTest {
    @Test
    fun failedUpgradeLeavesV2ReadableAndCanBeRetried() {
        val context = RuntimeEnvironment.getApplication()
        val file = context.getDatabasePath("activity-logger.db")
        file.parentFile!!.mkdirs()
        SQLiteDatabase.openOrCreateDatabase(file, null).use { db ->
            db.execSQL(
                """
                CREATE TABLE voice_logs (
                    id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL, zone_id TEXT NOT NULL,
                    state TEXT NOT NULL, duration INTEGER, trashed_at INTEGER)
            """
                    .trimIndent()
            )
            db.execSQL(
                """
                CREATE TABLE text_logs (
                    id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL, zone_id TEXT NOT NULL,
                    trashed_at INTEGER, text TEXT NOT NULL, updated_at INTEGER NOT NULL, draft INTEGER NOT NULL)
            """
                    .trimIndent()
            )
            db.execSQL(
                "INSERT INTO text_logs VALUES ('legacy', 10, 'UTC', NULL, 'Earlier writing', 51, 1)"
            )
            db.version = 2
            // Force a schema error during the upgrade on this disposable database.
            db.execSQL("CREATE TABLE note_changes (test_marker INTEGER)")
        }

        val history = VoiceHistory(context)
        assertThrows(SQLiteException::class.java) { history.open() }

        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            assertEquals(2, db.version)
            db.rawQuery("SELECT * FROM text_logs", null).use { row ->
                assertTrue(row.moveToFirst())
                assertEquals(7, row.columnCount)
                assertEquals("Earlier writing", row.getString(row.getColumnIndexOrThrow("text")))
                assertEquals(51L, row.getLong(row.getColumnIndexOrThrow("updated_at")))
            }
            db.execSQL("DROP TABLE note_changes")
        }

        history.open()
        val note = requireNotNull(history.getNote("legacy"))
        assertEquals("Earlier writing", note.text)
        assertTrue(note.draft)
        assertEquals(10L, note.startedAtMillis)
        assertEquals(51L, note.updatedAtMillis)
        assertEquals("Earlier writing", history.noteChanges(note.id).single().inserted)
    }
}
