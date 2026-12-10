package io.github.twocoolchampion.activitylogger

import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NoteEditorNavigationTest {
    @get:Rule val compose = createAndroidComposeRule<MainActivity>()

    @Test
    fun `Done after a pull leaves the accepted note intact`() = checkExit {
        compose.onNodeWithText("Done").performClick()
    }

    @Test
    fun `toolbar Back after a pull leaves the accepted note intact`() = checkExit {
        compose.onNodeWithContentDescription("Back").performClick()
    }

    @Test
    fun `system Back after a pull and Activity recreation leaves the accepted note intact`() =
        checkExit(recreate = true) {
            val activity = compose.activity
            compose.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
        }

    private fun checkExit(recreate: Boolean = false, exit: () -> Unit) {
        val app = compose.activity.application as ActivityLoggerApplication
        val history = app.voiceHistory
        val session = app.noteEditorSession
        // Keep a real local outbox while the test drives pulls directly.
        seedSyncedNote(history, activated = false)
        compose.runOnIdle {
            session.open(NoteEditor.from(checkNotNull(history.getNote(EDITOR_NOTE_ID))))
        }
        compose.onNodeWithText("Done").assertExists()

        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.moveToState(Lifecycle.State.RESUMED)
        pullEditorRevision(history, 2, "Agent revision two")
        if (recreate) scenario.recreate()
        val pulled = history.getNote(EDITOR_NOTE_ID)
        val changes = history.noteChanges(EDITOR_NOTE_ID)

        exit()
        compose.waitUntil(timeoutMillis = 5_000) { session.editor.value == null }
        assertEquals(2L, pulled?.syncedRevision)
        assertEquals("Agent revision two", pulled?.text)
        assertEquals(pulled, history.getNote(EDITOR_NOTE_ID))
        assertEquals(2, changes.size)
        assertEquals(changes, history.noteChanges(EDITOR_NOTE_ID))
        assertEquals(listOf(pulled), history.journalSnapshot())
        val stage = checkNotNull(history.migrationStage)
        assertFalse(checkNotNull(stage.status()).pending)
        assertNull(stage.nextBatch())
    }
}
