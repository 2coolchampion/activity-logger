package io.github.twocoolchampion.activitylogger

import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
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

    @Test
    fun `one pending change hides the stale no changes status`() {
        renderStatus(pending = 1)
        compose.onNodeWithText("1 local change awaiting backup.").assertIsDisplayed()
        compose.onNodeWithText(NO_CHANGES_STATUS).assertDoesNotExist()
    }

    @Test
    fun `two pending changes use plural copy`() {
        renderStatus(pending = 2)
        compose.onNodeWithText("2 local changes awaiting backup.").assertIsDisplayed()
        compose.onNodeWithText(NO_CHANGES_STATUS).assertDoesNotExist()
    }

    @Test
    fun `zero pending changes keep the no changes status`() {
        renderStatus(pending = 0)
        compose.onNodeWithText(NO_CHANGES_STATUS).assertIsDisplayed()
        compose.onNodeWithText("awaiting backup.", substring = true).assertDoesNotExist()
    }

    @Test
    fun `unknown pending count keeps the no changes status`() {
        renderStatus(pending = null)
        compose.onNodeWithText(NO_CHANGES_STATUS).assertIsDisplayed()
        compose.onNodeWithText("awaiting backup.", substring = true).assertDoesNotExist()
    }

    @Test
    fun `pending changes keep the running backup status`() {
        val running = "Backing up to Google Drive…"
        renderStatus(pending = 1, status = running)
        compose.onNodeWithText("1 local change awaiting backup.").assertIsDisplayed()
        compose.onNodeWithText(running).assertIsDisplayed()
    }

    @Test
    fun `pending changes keep the backup error status`() {
        val error = DriveBackup.errorMessage(java.io.IOException())
        renderStatus(pending = 1, status = error)
        compose.onNodeWithText("1 local change awaiting backup.").assertIsDisplayed()
        compose.onNodeWithText(error).assertIsDisplayed()
    }

    private fun renderStatus(pending: Int?, status: String = NO_CHANGES_STATUS) {
        render(screen.copy(status = screen.status.copy(pendingCount = pending, status = status)))
    }

    private fun render(state: BackupScreenState, onEvent: (BackupScreenEvent) -> Unit = {}) {
        compose.runOnIdle {
            compose.activity.setContent {
                JournalTheme(JournalAppearance.SYSTEM) { BackupScreen(state, onEvent) }
            }
        }
    }

    private companion object {
        const val NO_CHANGES_STATUS = "No local changes to back up."
    }
}
