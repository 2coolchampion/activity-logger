package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class BackupDiagnosticsTest {
    @Test
    fun meteredInternetRequiresConsentAndUnvalidatedNetworksAlwaysWait() {
        val metered = BackupConnection(internet = true, validated = true, transports = "wifi")
        assertFalse(metered.canUpload())
        assertTrue(metered.canUpload(allowMetered = true))
        assertTrue(metered.copy(unmetered = true).canUpload())
        assertFalse(metered.copy(validated = false).canUpload(allowMetered = true))
        assertFalse(BackupConnection().canUpload(allowMetered = true))
    }

    @Test
    fun diagnosticsIncludeSchedulerAndSafeFailureCodesWithoutAccountOrDestination() {
        val context = RuntimeEnvironment.getApplication()
        val state = DriveBackupState(context)
        state.connect(DriveAccount("account-private-id", "Private Name", "private@example.com"))
        state.setDestination(RemoteBackupFile("folder-private-id", "Private Folder"))
        state.updateStatus("Raw status could contain private data.")
        val diagnostic = BackupDiagnostics(context)
        val failure = IllegalArgumentException("Raw error could contain private data.")
        diagnostic.record(
            BackupEvent.FAILED,
            "stage=read-journal error=${backupErrorCode(failure)}",
        )

        val report =
            BackupDiagnostics(context)
                .report(state, BackupConnection(), "Manual: ENQUEUED (attempts 0)", 15)
        assertTrue(report.contains("Drive connected: true"))
        assertTrue(report.contains("Pending changes: 15"))
        assertTrue(report.contains("Manual: ENQUEUED (attempts 0)"))
        assertTrue(report.contains("stage=read-journal error=invalid-data"))
        assertFalse(report.contains("private", ignoreCase = true))
    }
}
