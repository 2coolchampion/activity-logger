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

    private fun snapshot(log: TextLog, history: List<NoteChange>): JSONObject {
        val note = JSONObject().put("noteId", log.id).put("revision", 2).put("text", log.text)
            .put("migration", MigrationNote(log, history).stageJson())
        val payload = JSONObject().put("journalId", enrollment.journalId).put("notes", JSONArray().put(note))
            .put("retired", JSONArray()).put("cursor", CHECKPOINT).toString()
        return JSONObject().put("payload", payload).put("digest", sha256(payload.byteInputStream()))
    }

    private companion object {
        const val CHECKPOINT = "e9c2a983-12e4-424c-8a6e-47fee031dfba"
    }
}
