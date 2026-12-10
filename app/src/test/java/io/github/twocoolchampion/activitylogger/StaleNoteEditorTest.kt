package io.github.twocoolchampion.activitylogger

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class StaleNoteEditorTest {
    private val context = RuntimeEnvironment.getApplication()
    private val history = VoiceHistory(context, enableCloudSync = true)
    private val stage = checkNotNull(history.migrationStage)

    @After fun closeJournal() = history.close()

    @Test
    fun `finishing an untouched stale editor before the refresh is delivered does not write`() =
        runBlocking {
            seedSyncedNote(history)
            withSession { session, _ ->
                session.open(NoteEditor.from(note()))
                pullEditorRevision(history, 2, "Agent revision two")
                val changes = history.noteChanges(EDITOR_NOTE_ID)
                val feedVersion = history.feedVersion.value
                assertEquals(1L, session.editor.value?.observed?.revision)
                assertNull(session.finish())
                assertNull(session.editor.value)
                assertEquals(feedVersion, history.feedVersion.value)
                assertEquals(changes, history.noteChanges(EDITOR_NOTE_ID))
                assertAcceptedRevisionTwo()
            }
        }

    @Test
    fun `committed pull refreshes a clean editor and the native field does not emit an edit`() =
        runBlocking {
            seedSyncedNote(history)
            val styled = note()
            history.saveNote(NoteEditor.from(styled).copy(formatJson = BOLD), publishDraft = false)
            stage.acknowledge(checkNotNull(stage.nextBatch()))
            withSession { session, _ ->
                val opened = NoteEditor.from(note())
                session.open(opened)
                val field = NativeNoteField(context)
                field.bindDocument(opened.text, opened.formatJson)
                assertEquals(BOLD, field.formatJson)
                var callbacks = 0
                field.onDocumentChange = { text, format, start, count ->
                    callbacks++
                    session.change(opened, text, format, start, count)
                }

                pullEditorRevision(history, 3, "Agent revision three")
                val refreshed =
                    withTimeout(5_000) { session.editor.first { it?.observed?.revision == 3L } }!!
                field.bindDocument(refreshed.text, refreshed.formatJson)
                assertEquals("Agent revision three", field.text.toString())
                assertEquals("", field.formatJson)
                assertEquals(0, callbacks)
                assertFalse(refreshed.dirty)
                assertFalse(checkNotNull(stage.status()).pending)
            }
        }

    @Test
    fun `input from a stale native binding recovers as a separate note even after the clean refresh`() =
        runBlocking {
            seedSyncedNote(history)
            withSession { session, _ ->
                val displayed = NoteEditor.from(note())
                session.open(displayed)
                pullEditorRevision(history, 2, "Agent revision two")
                withTimeout(5_000) { session.editor.first { it?.observed?.revision == 2L } }
                val changes = history.noteChanges(EDITOR_NOTE_ID)
                session.change(displayed, "Local typing on revision one", BOLD, null, null)
                val copy =
                    withTimeout(5_000) { session.editor.first { it?.id != EDITOR_NOTE_ID } }!!
                assertEquals("Local typing on revision one", copy.text)
                assertEquals(BOLD, copy.formatJson)
                assertTrue(copy.draft)
                assertNotNull(session.notice.value)
                assertEquals(changes, history.noteChanges(EDITOR_NOTE_ID))
                assertEquals(listOf(copy.text), stage.recoveredEdits())
                assertAcceptedRevisionTwo()
                assertNull(session.finish())

                val reopened = VoiceHistory(context, enableCloudSync = true)
                try {
                    assertEquals("Agent revision two", reopened.getNote(EDITOR_NOTE_ID)?.text)
                    val restoredCopy = NoteEditor.from(checkNotNull(reopened.getNote(copy.id)))
                    assertEquals(copy.text, restoredCopy.text)
                    assertEquals(BOLD, restoredCopy.formatJson)
                    assertFalse(restoredCopy.dirty)
                    assertEquals(listOf(copy.text), reopened.migrationStage?.recoveredEdits())
                } finally {
                    reopened.close()
                }
            }
        }

    @Test
    fun `a formatting-only edit detects a changed format at the same revision and timestamp`() {
        seedSyncedNote(history)
        val observed = NoteEditor.from(note())
        val saved = history.saveNote(observed.copy(formatJson = BOLD), publishDraft = false).note!!
        assertEquals(observed.observed?.updatedAt, saved.updatedAtMillis)
        assertEquals(observed.observed?.revision, saved.syncedRevision)
        val changes = history.noteChanges(EDITOR_NOTE_ID)
        val originalBatch = checkNotNull(stage.nextBatch())
        val recovered = history.saveNote(observed.copy(formatJson = ITALIC), publishDraft = false)
        assertTrue(recovered.recovered)
        assertEquals(ITALIC, recovered.note?.formatJson)
        assertEquals(BOLD, note().formatJson)
        assertEquals(changes, history.noteChanges(EDITOR_NOTE_ID))
        assertEquals(1L, JSONObject(originalBatch.body).getLong("baseRevision"))
        stage.acknowledge(originalBatch)
        assertNull(stage.nextBatch())
    }

    @Test
    fun `matching text and timestamp do not let a stale editor adopt a pulled revision`() {
        seedSyncedNote(history)
        val observed = NoteEditor.from(note())
        pullEditorRevision(history, 2, observed.text)
        assertEquals(observed.observed?.updatedAt, note().updatedAtMillis)
        assertTrue(
            history.saveNote(observed.copy(text = "Stale input"), publishDraft = false).recovered
        )
        assertEquals(2L, note().syncedRevision)
        assertNull(stage.nextBatch())
    }

    @Test
    fun `a local unsynced baseline does not adopt a new synced revision`() {
        history.saveNote(
            NoteEditor(EDITOR_NOTE_ID, "Same text", 1_000, "UTC", draft = false),
            publishDraft = false,
            atMillis = 1_000,
        )
        startEditorOutbox(history)
        val observed = NoteEditor.from(note())
        assertNull(observed.observed?.revision)
        pullEditorRevision(history, 1, observed.text)
        assertEquals(observed.observed?.updatedAt, note().updatedAtMillis)
        val saved = history.saveNote(observed.copy(formatJson = BOLD), publishDraft = false)
        assertTrue(saved.recovered)
        assertEquals("", note().formatJson)
        assertEquals(BOLD, saved.note?.formatJson)
        assertNull(stage.nextBatch())
    }

    @Test
    fun `changed stored text is detected even when revision, timestamp and format match`() {
        seedSyncedNote(history)
        val observed = NoteEditor.from(note())
        val updated =
            history
                .saveNote(
                    observed.copy(text = "Concurrent content"),
                    publishDraft = false,
                    atMillis = checkNotNull(observed.observed).updatedAt,
                )
                .note!!
        assertEquals(observed.observed.updatedAt, updated.updatedAtMillis)
        val result = history.saveNote(observed.copy(text = "Stale content"), publishDraft = false)
        assertTrue(result.recovered)
        assertEquals(updated, note())
        assertEquals("Stale content", result.note?.text)
    }

    @Test
    fun `untouched empty and seeded drafts and a reopened persisted draft are strict no ops`() =
        runBlocking {
            seedSyncedNote(history)
            val persisted =
                history
                    .saveNote(
                        NoteEditor.new().copy(text = "Interrupted draft"),
                        publishDraft = false,
                    )
                    .note!!
            withSession { session, _ ->
                val before = history.journalSnapshot()
                val version = history.feedVersion.value
                val changes = history.noteChanges(persisted.id)
                for (editor in
                    listOf(
                        NoteEditor.new(),
                        NoteEditor.new("A starter"),
                        NoteEditor.from(persisted),
                        NoteEditor.from(note()),
                    )) {
                    session.open(editor)
                    assertNull(session.finish())
                    assertNull(session.editor.value)
                }
                assertEquals(version, history.feedVersion.value)
                assertEquals(before, history.journalSnapshot())
                assertEquals(changes, history.noteChanges(persisted.id))
                assertNull(stage.nextBatch())
            }
        }

    @Test
    fun `queued edits use exact local commits and recognize a successful local acknowledgment`() =
        runBlocking {
            seedSyncedNote(history)
            withSession { _, queue ->
                val opened = NoteEditor.from(note())
                val first = queue.submit(opened.copy(text = "First phone edit"))
                val second = queue.submit(opened.copy(text = "Second phone edit"), first)
                val result = second.await()
                assertFalse(result.recovered)
                assertEquals("Second phone edit", result.note?.text)
                assertEquals(3, history.noteChanges(EDITOR_NOTE_ID).size)
                val firstBatch = checkNotNull(stage.nextBatch())
                assertEquals(1L, JSONObject(firstBatch.body).getLong("baseRevision"))
                stage.acknowledge(firstBatch)
                assertEquals(2L, note().syncedRevision)
                val third = queue.submit(opened.copy(text = "Third phone edit"), second).await()
                assertFalse(third.recovered)
                assertEquals("Third phone edit", note().text)
                assertEquals(
                    2L,
                    JSONObject(checkNotNull(stage.nextBatch()).body).getLong("baseRevision"),
                )
                assertFalse(checkNotNull(stage.status()).hasRecoveredEdits)
            }
        }

    @Test
    fun `a committed pull ahead of pending edits recovers the latest capture without sending a batch`() =
        runBlocking {
            seedSyncedNote(history)
            withSession { _, queue ->
                val stale = NoteEditor.from(note())
                lateinit var first: Deferred<NoteSaveResult>
                lateinit var second: Deferred<NoteSaveResult>
                val latest = stale.copy(text = "Latest unsent edit", formatJson = BOLD)
                synchronized(history) {
                    first = queue.submit(stale.copy(text = "First unsent edit"))
                    second = queue.submit(latest, first)
                    pullEditorRevision(history, 2, "Agent revision two")
                }
                val finished = queue.finish(latest, second, editedDraft = false).await()
                assertTrue(finished.recovered)
                assertEquals(first.await().note?.id, finished.note?.id)
                assertNotEquals(EDITOR_NOTE_ID, finished.note?.id)
                assertEquals(latest.text, finished.note?.text)
                assertEquals(BOLD, finished.note?.formatJson)
                assertTrue(finished.note!!.draft)
                assertEquals(2, history.journalSnapshot().size)
                assertEquals(2, history.noteChanges(EDITOR_NOTE_ID).size)
                assertAcceptedRevisionTwo()
            }
        }

    @Test
    fun `a pull between two committed saves cannot advance the second capture past the agent revision`() =
        runBlocking {
            seedSyncedNote(history)
            withSession { _, queue ->
                val opened = NoteEditor.from(note())
                val first = queue.submit(opened.copy(text = "Saved before the pull"))
                assertEquals("Saved before the pull", first.await().note?.text)
                pullEditorRevision(history, 2, "Agent revision two")

                val next =
                    queue
                        .submit(
                            opened.copy(text = "Queued second edit", formatJson = ITALIC),
                            first,
                        )
                        .await()
                assertTrue(next.recovered)
                assertEquals("Queued second edit", next.note?.text)
                assertEquals(ITALIC, next.note?.formatJson)
                val batch = checkNotNull(stage.nextBatch())
                assertEquals(1L, JSONObject(batch.body).getLong("baseRevision"))
                stage.acknowledge(batch, conflictRevision = 2)
                assertEquals(
                    setOf("Saved before the pull", "Queued second edit"),
                    stage.recoveredEdits().toSet(),
                )
                assertAcceptedRevisionTwo()
            }
        }

    private suspend fun withSession(test: suspend (NoteEditorSession, NoteAutosave) -> Unit) {
        val scope = CoroutineScope(currentCoroutineContext() + SupervisorJob())
        val autosave = NoteAutosave(history)
        try {
            test(NoteEditorSession(history, autosave, scope), autosave)
        } finally {
            scope.cancel()
            val drained = CompletableDeferred<Unit>()
            autosave.closeWhenSaved { drained.complete(Unit) }
            withTimeout(5_000) { drained.await() }
        }
    }

    private fun note() = checkNotNull(history.getNote(EDITOR_NOTE_ID))

    private fun assertAcceptedRevisionTwo() {
        assertEquals("Agent revision two", note().text)
        assertEquals(2L, note().syncedRevision)
        assertNull(stage.nextBatch())
    }
}

private const val BOLD = """[["b",0,4]]"""
private const val ITALIC = """[["i",0,4]]"""
internal const val EDITOR_NOTE_ID = "open-editor"

internal fun startEditorOutbox(history: VoiceHistory, activated: Boolean = true) {
    val stage = checkNotNull(history.migrationStage)
    val connection = checkNotNull(stagingConnection(PRODUCTION_ORIGIN, "a".repeat(64)))
    history.startMigrationUpload(
        history.textMigrationCheckpoint().preview().checkpointId,
        connection,
    )
    while (true) {
        val batch = stage.nextBatch() ?: break
        stage.acknowledge(batch)
    }
    if (activated) {
        val checkpoint = checkNotNull(history.stagedMigrationCheckpoint())
        check(stage.recordVerification(checkpoint))
        stage.confirmActivation(checkpoint)
        stage.recordActivation(checkpoint, "22222222-2222-4222-8222-222222222222")
    }
}

internal fun seedSyncedNote(history: VoiceHistory, activated: Boolean = true) {
    startEditorOutbox(history, activated)
    pullEditorRevision(history, 1, "Initial note")
}

internal fun pullEditorRevision(history: VoiceHistory, revision: Long, text: String) {
    val provenance =
        SyncedNoteProvenance(
            connectionId = "agent",
            clientName = "Agent",
            label = null,
            createdAtMillis = 1_000,
            sourceCreatedAtMillis = null,
            acceptedAtMillis = revision * 1_000,
            captureZone = "UTC",
            editedAtMillis = revision * 1_000,
            sourceEditedAtMillis = null,
        )
    val change =
        SyncedChange(
            EDITOR_NOTE_ID,
            revision,
            text,
            deleted = false,
            hasMigrationPayload = false,
            provenance,
        )
    history.applyPulledChanges(null, SyncedChangesPage(listOf(change), cursor = null, more = false))
}
