package io.github.twocoolchampion.activitylogger

import android.database.sqlite.SQLiteDatabase

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class FixtureSyncStoreTest {
    private val context = RuntimeEnvironment.getApplication()
    private val path = File(context.noBackupFilesDir, "fixture-test.db")
    private val id = "53936038-ddef-4be2-aba0-fd09a7440a7d"
    private fun note(revision: Int, minutes: Int) = FixtureVersion(id, revision, "Walked $minutes minutes.")

    @Test fun queuedEditAndExactRequestSurviveReopenAndNewerAcceptedPage() {
        val pending = FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, FixturePage(listOf(note(1, 5)), "first", false))
            store.save(id, note(2, 10).text, 1)
            assertEquals(note(2, 10).text, store.notes().single().text)
            assertTrue(store.notes().single().pending)
            store.nextRequest()!!
        }
        FixtureSyncStore(context, path).use { store ->
            assertEquals("first", store.cursor())
            assertTrue(store.notes().single().pending)
            assertEquals(pending, store.nextRequest())
            store.applyPage("first", FixturePage(listOf(note(2, 10), note(3, 15)), "later", false))
            assertEquals(note(2, 10).text, store.notes().single().text)
            store.finish(pending, FixtureOutcome.Accepted(note(2, 10)))
            assertFalse(store.notes().single().pending)
            assertEquals(note(3, 15).text, store.notes().single().text)
        }
    }

    @Test fun overlappingVersionsSurviveReopenAndFurtherChanges() {
        val pending = FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, FixturePage(listOf(note(2, 10)), "base", false))
            store.save(id, note(3, 20).text, 2)
            store.nextRequest()!!
        }
        FixtureSyncStore(context, path).use { store ->
            val conflict = FixtureOutcome.Conflict(note(3, 15), "Walked 20 minutes.")
            store.finish(pending, conflict)
            store.finish(pending, conflict)
            store.applyPage("base", FixturePage(listOf(note(4, 5)), "fourth", false))
        }
        FixtureSyncStore(context, path).use { store ->
            assertEquals(note(4, 5).text, store.notes().single().text)
            assertFalse(store.notes().single().pending)
            assertEquals(listOf(FixtureConflict(note(3, 15), "Walked 20 minutes.")), store.conflicts(id))
        }
    }

    @Test fun repeatedPageCannotMoveCheckpointBackAndSuccessorsUseAcceptedBase() {
        val firstPage = FixturePage(listOf(note(1, 5)), "first", true)
        FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, firstPage)
            store.save(id, note(2, 10).text, 1)
            store.save(id, note(3, 20).text, 1)
            val first = store.nextRequest()!!
            assertEquals(1, first.baseRevision)
            store.finish(first, FixtureOutcome.Accepted(note(2, 10)))
            assertEquals(2, store.nextRequest()!!.baseRevision)
        }
        FixtureSyncStore(context, path).use { store ->
            assertEquals("first", store.cursor())
            store.applyPage("first", FixturePage(listOf(note(2, 10)), "second", false))
            store.applyPage(null, firstPage)
            assertEquals("second", store.cursor())
            assertEquals(note(3, 20).text, store.notes().single().text)
        }
    }

    @Test fun tombstoneHidesActiveNoteAndPreservesPendingTextUntilOneRecoverySurvivesRestart() {
        val tombstone = FixtureTombstone(id, 2)
        val pending = FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, FixturePage(listOf(note(1, 5)), "first", false))
            store.save(id, note(2, 20).text, 1)
            val pending = store.nextRequest()!!
            store.applyPage("first", FixturePage(listOf(tombstone), "deleted", false))
            assertTrue(store.notes().isEmpty())
            assertTrue(store.deletedRecoveries().isEmpty())
            assertEquals(pending, store.nextRequest())
            pending
        }
        FixtureSyncStore(context, path).use { store ->
            val result = FixtureOutcome.Deleted(tombstone, pending.text)
            store.finish(pending, result)
            store.finish(pending, result)
            assertNull(store.nextRequest())
        }
        FixtureSyncStore(context, path).use { store ->
            assertEquals("deleted", store.cursor())
            assertTrue(store.notes().isEmpty())
            assertEquals(listOf(FixtureConflict(null, pending.text)), store.deletedRecoveries())
        }
    }

    @Test fun v1FixtureUpgradeKeepsCachedNoteCursorAndExactPendingOperation() {
        val pending = FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, FixturePage(listOf(note(1, 5)), "first", false))
            store.save(id, note(2, 10).text, 1)
            store.nextRequest()!!
        }
        SQLiteDatabase.openDatabase(path.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            // Recreate the v1 shape with the same persisted rows and schema version.
            db.execSQL("DROP TABLE retired")
            db.version = 1
        }
        FixtureSyncStore(context, path).use { store ->
            assertEquals("first", store.cursor())
            assertEquals(1, store.notes().single().revision)
            assertEquals(pending, store.nextRequest())
            store.applyPage("first", FixturePage(listOf(FixtureTombstone(id, 2)), "deleted", false))
            assertTrue(store.notes().isEmpty())
            assertEquals(pending, store.nextRequest())
        }
    }

    @Test fun confirmingAnEarlierAcceptedWriteAfterSnapshotLeavesRetiredIdAbsent() {
        FixtureSyncStore(context, path).use { store ->
            store.applyPage(null, FixturePage(listOf(note(1, 5)), "first", false))
            store.save(id, note(2, 10).text, 1)
            val pending = store.nextRequest()!!
            store.applySnapshot("first", FixtureServerSnapshot(emptyList(), listOf(FixtureTombstone(id, 3)), "snapshot"))
            store.finish(pending, FixtureOutcome.Accepted(note(2, 10)))
            assertEquals("snapshot", store.cursor())
            assertNull(store.nextRequest())
            assertTrue(store.notes().isEmpty())
        }
    }
}
