package io.github.twocoolchampion.activitylogger

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class JournalDrawerTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val app
        get() = RuntimeEnvironment.getApplication() as ActivityLoggerApplication

    @Test
    fun `launcher journal opens Cloud sync`() {
        ActivityScenario.launch(MainActivity::class.java).use { openCloudSync() }
    }

    @Test
    fun `toolbar Back returns to the recording widget journal without starting capture again`() {
        val shadow = shadowOf(app)
        shadow.grantPermissions(
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.POST_NOTIFICATIONS,
        )
        ActivityScenario.launch(WidgetRecordingActivity::class.java).use { scenario ->
            // Robolectric records the foreground-service request without running the microphone.
            val recording = checkNotNull(shadow.nextStartedService)
            assertTrue(RecordingService.startIntent(app).filterEquals(recording))

            verifyWidgetReturn(scenario) {
                compose.onNodeWithContentDescription("Back").performClick()
            }
        }
    }

    @Test
    fun `system Back returns to the note widget journal without reopening capture`() {
        ActivityScenario.launch(WidgetNoteActivity::class.java).use { scenario ->
            compose.onNodeWithText("Done").performClick()
            compose.waitUntil(timeoutMillis = 5_000) { app.noteEditorSession.editor.value == null }

            verifyWidgetReturn(scenario) { staging ->
                compose.runOnIdle { staging.onBackPressedDispatcher.onBackPressed() }
            }
        }
    }

    @Test
    fun `Cloud sync stays in the calling task and still accepts browser callbacks`() {
        val component = ComponentName(app, FirstPhoneStagingActivity::class.java)
        val pm = app.packageManager
        // Robolectric shadows the integer-flags overload on API 34.
        val staging = pm.getActivityInfo(component, 0)
        assertEquals(ActivityInfo.LAUNCH_SINGLE_TOP, staging.launchMode)
        val taskFlags =
            ActivityInfo.FLAG_ALLOW_TASK_REPARENTING or
                ActivityInfo.FLAG_CLEAR_TASK_ON_LAUNCH or
                ActivityInfo.FLAG_EXCLUDE_FROM_RECENTS or
                ActivityInfo.FLAG_FINISH_ON_TASK_LAUNCH or
                ActivityInfo.FLAG_NO_HISTORY
        assertEquals(0, staging.flags and taskFlags)
        for (entry in listOf(WidgetRecordingActivity::class.java, WidgetNoteActivity::class.java)) {
            val widget = pm.getActivityInfo(ComponentName(app, entry), 0)
            assertEquals(staging.taskAffinity, widget.taskAffinity)
        }
        val callback =
            Intent(Intent.ACTION_VIEW, Uri.parse("$STAGING_CALLBACK://callback"))
                .addCategory(Intent.CATEGORY_BROWSABLE)
        val handler = pm.resolveActivity(callback, PackageManager.MATCH_DEFAULT_ONLY)
        assertTrue(staging.exported)
        assertEquals(component.className, handler?.activityInfo?.name)
    }

    private fun openCloudSync(): Intent {
        compose.onNodeWithContentDescription("Open journal menu").performClick()
        val cloudSync = compose.onNodeWithText("Cloud sync")
        cloudSync.assertIsDisplayed()
        compose.onNodeWithText("Shared notes").assertDoesNotExist()
        cloudSync.performClick()
        compose.waitForIdle()
        val intent = checkNotNull(shadowOf(app).nextStartedActivity)
        assertEquals(ComponentName(app, FirstPhoneStagingActivity::class.java), intent.component)
        assertEquals(0, intent.flags)
        return intent
    }

    private fun <A : MainActivity> verifyWidgetReturn(
        scenario: ActivityScenario<A>,
        back: (FirstPhoneStagingActivity) -> Unit,
    ) {
        lateinit var caller: A
        scenario.onActivity { caller = it }
        val intent = openCloudSync()

        // The shadow captures startActivity. Drive the stop and resume Android delivers around it.
        scenario.moveToState(Lifecycle.State.CREATED)
        Robolectric.buildActivity(FirstPhoneStagingActivity::class.java, intent).use { controller ->
            val staging = controller.setup().get()
            compose.onNodeWithText("Cloud sync").assertIsDisplayed()
            back(staging)
            compose.runOnIdle { assertTrue(staging.isFinishing) }
        }
        scenario.moveToState(Lifecycle.State.RESUMED)

        scenario.onActivity {
            assertSame(caller, it)
            assertFalse(it.isFinishing)
            assertFalse(shadowOf(it).isTaskMovedToBack)
            assertNull(app.noteEditorSession.editor.value)
        }
        compose.onNodeWithContentDescription("Open journal menu").assertIsDisplayed()
        compose.onNodeWithText("Done").assertDoesNotExist()
        assertNull(shadowOf(app).nextStartedService)
    }
}
