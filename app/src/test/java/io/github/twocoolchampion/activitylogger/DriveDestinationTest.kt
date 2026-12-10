package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class DriveDestinationTest {
    @Test
    fun newDestinationAndAccountResetOnlyTheirCurrentVerificationState() {
        val context = RuntimeEnvironment.getApplication()
        val state = DriveBackupState(context)
        val first = DriveAccount("one", "First", "first@example.com")
        val second = DriveAccount("two", "Second", "second@example.com")
        val folder = RemoteBackupFile("folder", "Journal")
        state.connect(first)
        state.complete(BackupCommit("first-backup", 200), mapOf("note" to "hash"))
        state.connect(first)
        assertEquals(200L, state.lastBackupMillis)
        assertEquals(0, state.countChanged(mapOf("note" to "hash")))

        state.setDestination(folder)
        assertEquals("folder", DriveBackupState(context).folderId)
        assertEquals(0L, state.lastBackupMillis)
        assertEquals(1, state.countChanged(mapOf("note" to "hash")))
        state.complete(BackupCommit("second-backup", 400), mapOf("note" to "hash"))
        state.setDestination(folder)
        assertEquals(400L, state.lastBackupMillis)

        state.connect(second)
        assertEquals("two", state.accountId)
        assertNull(state.folderId)
        assertEquals(0L, state.lastBackupMillis)
        assertEquals(1, state.countChanged(mapOf("note" to "hash")))
    }

    @Test
    fun meteredConsentExpiresWhenChangingAwayAndBackToADestination() {
        val state = DriveBackupState(RuntimeEnvironment.getApplication())
        val account = DriveAccount("one", "First", "first@example.com")
        state.connect(account)
        val consentRevision = state.destinationRevision
        state.connect(account)
        assertEquals(consentRevision, state.destinationRevision)

        state.setDestination(RemoteBackupFile("second", "Second"))
        state.setDestination(null)
        assertNotEquals(consentRevision, state.destinationRevision)
        val nextRevision = state.destinationRevision

        state.disconnect()
        state.connect(account)
        assertNotEquals(nextRevision, state.destinationRevision)
    }

    @Test
    fun recognizesFolderLinksAndDoesNotAcceptOtherHosts() {
        assertEquals(
            "folder-ID_1",
            driveFolderId("https://drive.google.com/drive/u/0/folders/folder-ID_1?usp=sharing"),
        )
        assertEquals("folder-ID_1", driveFolderId("https://drive.google.com/open?id=folder-ID_1"))
        assertNull(driveFolderId("https://drive.google.com.example.com/drive/folders/folder-ID_1"))
        assertNull(driveFolderId("https://drive.google.com/file/d/a-document/view"))
    }
}
