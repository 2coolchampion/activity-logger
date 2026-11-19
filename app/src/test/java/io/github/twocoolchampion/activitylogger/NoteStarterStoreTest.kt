package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class NoteStarterStoreTest {
    @Test
    fun `reopening quick capture keeps customized names and multiline text`() {
        val context = RuntimeEnvironment.getApplication()
        val morning = NoteStarter("Morning check-in", "Energy:\n\nOne thing today:\n")
        val followUp = NoteStarter("Follow-up", "Next step:\n\nFollow up:\n")

        NoteStarterStore(context).save(listOf(morning, followUp))

        assertEquals(listOf(morning, followUp), NoteStarterStore(context).load())
    }
}
