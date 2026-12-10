package io.github.twocoolchampion.activitylogger

import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BackupScreenTest {
    @get:Rule val compose = createAndroidComposeRule<MainActivity>()

    private val generation = BackupGeneration("generation", 1_000L, 2)
    private val screen =
        BackupScreenState(
            status = DriveBackupStatus("Owner", null, 0L, "", null, null),
            connection = BackupConnection(),
            working = false,
            workingMessage = "Working…",
            message = null,
            error = false,
            generations = listOf(generation),
            restoreReview = null,
            failedRemoval = null,
            confirmMetered = false,
            switchAccount = false,
            folders = null,
        )

    @Test
    fun `working state disables starting another restore`() {
        render(screen.copy(working = true, workingMessage = "Verifying and restoring backup…"))
        compose.onNodeWithText("Verifying and restoring backup…").assertExists()
        compose.onNodeWithText("Restore from Google Drive").assertIsNotEnabled()
    }

    @Test
    fun `restore confirmation renders the selected generation and dispatches confirm`() {
        val events = mutableListOf<BackupScreenEvent>()
        render(screen.copy(restoreReview = BackupRestoreReview.Confirm(generation))) {
            events.add(it)
        }
        compose.onNodeWithText("Restore 2 logs?").assertExists()
        compose.onNodeWithText("Verify and restore").performClick()
        compose.runOnIdle { assertEquals(listOf(BackupScreenEvent.ConfirmRestore), events) }
    }

    private fun render(state: BackupScreenState, onEvent: (BackupScreenEvent) -> Unit = {}) {
        compose.runOnIdle {
            compose.activity.setContent {
                JournalTheme(JournalAppearance.SYSTEM) { BackupScreen(state, onEvent) }
            }
        }
    }
}
