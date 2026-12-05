package io.github.twocoolchampion.activitylogger

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, application = ActivityLoggerApplication::class)
class ReplacementJournalTest {
    private val context = RuntimeEnvironment.getApplication()
    private val old = VoiceHistory.get(context)
    private val replacement = ReplacementJournal(context)
    private val enrollment = ReplacementEnrollment(
        FixtureConnection.parse("https://fixture.example", "a".repeat(64))!!,
        "4d87a8ba-3bef-4f90-bd7a-8635db95f86f", "synthetic-walk", "Synthetic walk journal",
    )

    @Test
    fun `only fixture rejections establish an attempt is terminal or a credential was unredeemed`() {
        assertTrue(ReplacementRejected(409, "already_confirmed").terminalRequest)
        assertTrue(ReplacementRejected(409, "invalid_approval").terminalRequest)
        assertTrue(ReplacementRejected(409, "request_unavailable").terminalRequest)
        assertFalse(ReplacementRejected(409, null).terminalRequest)
        assertFalse(ReplacementRejected(503, "request_unavailable").terminalRequest)
        assertTrue(ReplacementRejected(401, "unauthorized").unauthorizedInstallation)
        assertFalse(ReplacementRejected(401, null).unauthorizedInstallation)
    }

    @Test
    fun `browser request expiry survives reopening pending enrollment`() {
        val attempt = ReplacementAttempt(enrollment.connection.origin, enrollment.installationId, "b".repeat(64),
            enrollment.installationId, "https://fixture.example/sign-in", expiresAtMs = 1_767_000_000_000L)
        assertEquals(attempt, ReplacementAttempt.read(JSONObject(attempt.json().toString())))
    }

    @Test
    fun `a verified snapshot preserves the full note and older SQLite copy`() {
        old.saveNote(NoteEditor("fixture-river", "Walked 10 minutes.", 200L, "UTC", draft = false), done = true)
        val accepted = TextLog("fixture-river", 1_000L, "Europe/Zagreb", null,
            "Walked by the river. 🌱", 2_000L, false, """[["b",0,6]]""", true)
        val history = listOf(NoteChange.baseline(accepted.text, 2_000L))
        val response = snapshot(accepted, history)
        val altered = JSONObject(response.toString()).put("payload", response.getString("payload").replace("river", "park"))
        assertThrows(IllegalArgumentException::class.java) {
            replacement.join(enrollment, ReplacementSnapshot.verify(altered, enrollment.journalId))
        }
        assertNull(replacement.enrollment())
        assertNull(replacement.history.getNote(accepted.id))

        replacement.join(enrollment, ReplacementSnapshot.verify(response, enrollment.journalId))
        assertEquals(accepted, replacement.history.getNote(accepted.id))
        assertEquals(history, replacement.history.noteChanges(accepted.id))
        assertEquals("Walked 10 minutes.", old.getNote(accepted.id)?.text)
        assertTrue(replacement.history.saveNote(NoteEditor(accepted.id, accepted.text + " At noon.", 1_000L,
            "Europe/Zagreb", draft = false, formatJson = accepted.formatJson), done = true, atMillis = 3_000))
        assertEquals(" At noon.", replacement.history.noteChanges(accepted.id).last().inserted)
        replacement.close()
        val reopened = ReplacementJournal(context)
        assertEquals(enrollment.installationId, reopened.enrollment()?.installationId)
        assertEquals(CHECKPOINT, reopened.cursor())
        assertEquals(accepted.text + " At noon.", reopened.history.getNote(accepted.id)?.text)
        assertEquals("Walked 10 minutes.", old.getNote(accepted.id)?.text)
        reopened.close()
    }

    @Test
    fun `trash and restore stay local while permanent deletion queues the accepted revision`() {
        val note = joinedNote()
        val id = note.log.id
        val history = replacement.history
        history.moveToTrash(id, 4_000)
        assertNull(replacement.nextBatch())
        assertEquals(4_000L, history.getNote(id)?.trashedAtMillis)

        val edited = note.copy(log = note.log.copy(text = "An updated walk", updatedAtMillis = 3_000),
            changes = listOf(NoteChange.baseline("An updated walk", 3_000)))
        assertTrue(replacement.apply(CHECKPOINT, ReplacementPage(listOf(AcceptedText(id, 3, edited)), NEXT, false)))
        assertEquals(4_000L, history.getNote(id)?.trashedAtMillis)
        history.restore(id, 5_000)
        assertNull(replacement.nextBatch())
        assertEquals(edited.log, history.getNote(id))
        assertEquals(edited.changes, history.noteChanges(id))

        history.moveToTrash(id, 6_000)
        history.deletePermanently(setOf(id))
        assertNull(history.getNote(id))
        val queued = checkNotNull(replacement.nextBatch())
        val request = JSONObject(queued.body)
        assertTrue(request.isNull("part"))
        assertEquals(3L, request.getLong("baseRevision"))
        replacement.acknowledge(queued, ReplacementBatchOutcome.Accepted(4))
        assertTrue(replacement.apply(NEXT, ReplacementPage(listOf(AcceptedText(id, 4, null)), CHECKPOINT, false)))
        assertTrue(replacement.recoveredText().isEmpty())
        replacement.close()
    }

    @Test
    fun `remote retirement keeps a recovery copy of a trashed note and blocks restore`() {
        val note = joinedNote()
        val id = note.log.id
        val history = replacement.history
        history.moveToTrash(id, 4_000)
        assertTrue(replacement.apply(CHECKPOINT, ReplacementPage(listOf(AcceptedText(id, 3, null)), NEXT, false)))
        history.restore(id, 5_000)
        assertNull(history.getNote(id))
        assertNull(replacement.nextBatch())
        assertEquals(listOf(note.log.text), replacement.recoveredText())
        replacement.close()
    }

    @Test
    fun `Drive recovery can use the accepted checkpoint until an optimistic edit makes it ambiguous`() {
        val note = joinedNote().log
        val history = replacement.history
        val id = note.id
        history.moveToTrash(id, 3_000)
        assertEquals(EnrolledFixtureCheckpoint(CHECKPOINT, mapOf(id to note), emptySet()),
            history.replacementRecoveryCheckpoint())
        history.restore(id, 3_100)
        assertTrue(history.saveNote(NoteEditor(id, "Edited offline", note.startedAtMillis, note.zoneId, draft = false),
            done = true, atMillis = 4_000))
        assertNull(history.replacementRecoveryCheckpoint())

        val edited = MigrationNote(checkNotNull(history.getNote(id)), history.noteChanges(id))
        replacement.acknowledge(checkNotNull(replacement.nextBatch()), ReplacementBatchOutcome.Accepted(3))
        assertNull(history.replacementRecoveryCheckpoint())
        assertTrue(replacement.apply(CHECKPOINT, ReplacementPage(listOf(AcceptedText(id, 3, edited)), NEXT, false)))
        assertEquals(EnrolledFixtureCheckpoint(NEXT, mapOf(id to edited.log), emptySet()),
            history.replacementRecoveryCheckpoint())
        assertTrue(replacement.apply(NEXT, ReplacementPage(listOf(AcceptedText(id, 4, null)), CHECKPOINT, false)))
        assertEquals(EnrolledFixtureCheckpoint(CHECKPOINT, emptyMap(), setOf(id)), history.replacementRecoveryCheckpoint())
        replacement.close()
    }

    @Test
    fun `a rejected permanent deletion reports the kept cloud revision after reopening`() {
        val note = joinedNote()
        val id = note.log.id
        replacement.history.moveToTrash(id, 4_000)
        replacement.history.deletePermanently(setOf(id))
        replacement.acknowledge(checkNotNull(replacement.nextBatch()), ReplacementBatchOutcome.Conflict(3))
        assertTrue(replacement.apply(CHECKPOINT, ReplacementPage(listOf(AcceptedText(id, 3, note)), NEXT, false)))
        replacement.close()

        val reopened = ReplacementJournal(context)
        val notices = listOf(ReplacementDeletionConflict(id, 3))
        assertEquals(notices, reopened.conflictedDeletions())
        assertEquals(note.log, reopened.history.getNote(id))
        reopened.dismissDeletionConflicts(notices)
        reopened.history.moveToTrash(id, 5_000)
        reopened.history.deletePermanently(setOf(id))
        reopened.acknowledge(checkNotNull(reopened.nextBatch()), ReplacementBatchOutcome.Deleted(4))
        assertTrue(reopened.apply(NEXT, ReplacementPage(listOf(AcceptedText(id, 4, null)), CHECKPOINT, false)))
        assertNull(reopened.history.getNote(id))
        assertNull(reopened.nextBatch())
        assertTrue(reopened.conflictedDeletions().isEmpty())
        reopened.close()
    }

    @Test
    fun `a conflict with no cloud revision preserves local text and advances the queue`() {
        val note = joinedNote().log
        val history = replacement.history
        val text = "Walked back along the river."
        assertTrue(history.saveNote(NoteEditor(note.id, text, note.startedAtMillis, note.zoneId, draft = false),
            done = true, atMillis = 3_000))
        replacement.acknowledge(checkNotNull(replacement.nextBatch()), ReplacementBatchOutcome.Conflict(null))
        assertEquals(listOf(text), replacement.recoveredText())
        history.moveToTrash(note.id, 4_000)
        history.deletePermanently(setOf(note.id))
        replacement.acknowledge(checkNotNull(replacement.nextBatch()), ReplacementBatchOutcome.Conflict(null))
        assertNull(replacement.nextBatch())
        assertTrue(replacement.conflictedDeletions().isEmpty())
        replacement.close()
    }

    private fun joinedNote(): MigrationNote {
        val note = TextLog("fixture-river", 1_000L, "Europe/Zagreb", null, "Walked by the river. 🌱", 2_000L,
            false, "[]", true)
        val history = listOf(NoteChange.baseline(note.text, 2_000L))
        replacement.join(enrollment, ReplacementSnapshot.verify(snapshot(note, history), enrollment.journalId))
        return MigrationNote(note, history)
    }

    private fun snapshot(log: TextLog, history: List<NoteChange>): JSONObject {
        val note = JSONObject().put("noteId", log.id).put("revision", 2).put("text", log.text)
            .put("migration", MigrationNote(log, history).stageJson())
        val payload = JSONObject().put("journalId", enrollment.journalId).put("notes", JSONArray().put(note))
            .put("retired", JSONArray()).put("cursor", CHECKPOINT).toString()
        return JSONObject().put("payload", payload).put("digest", sha256(payload.byteInputStream()))
    }

    private companion object {
        const val CHECKPOINT = "e9c2a983-12e4-424c-8a6e-47fee031dfba"
        const val NEXT = "a71ae614-a782-419b-b72c-90d60ec3c992"
    }
}
