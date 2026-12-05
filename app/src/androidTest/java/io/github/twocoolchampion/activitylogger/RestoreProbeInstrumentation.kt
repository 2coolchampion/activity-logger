package io.github.twocoolchampion.activitylogger

import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.os.Bundle
import android.os.Process
import android.util.Log
import java.io.File
import java.nio.file.Files

/** Runs the restore checks with Android's real media and filesystem implementations. */
class RestoreProbeInstrumentation : Instrumentation() {
    private var probeArguments = Bundle()

    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        probeArguments = arguments ?: Bundle()
        start()
    }

    override fun onStart() {
        val enrollmentPhase = probeArguments.getString("enrollment_phase")
        if (enrollmentPhase != null) {
            runProbe(1, enrollmentPhase, total = 1) {
                ReplacementEnrollmentProbe(this, probeArguments).run(enrollmentPhase)
            }
            finish(Activity.RESULT_OK, Bundle().apply { putInt("fixture_pid", Process.myPid()) })
            return
        }
        val releaseStagingPhase = probeArguments.getString("release_staging_phase")
        if (releaseStagingPhase != null) {
            runProbe(1, releaseStagingPhase, total = 1) {
                FirstPhoneStagingProbe(this, probeArguments).run(releaseStagingPhase)
            }
            finish(Activity.RESULT_OK, Bundle().apply { putInt("fixture_pid", Process.myPid()) })
            return
        }
        val recoveryPhase = probeArguments.getString("drive_recovery_phase")
        if (recoveryPhase != null) {
            runProbe(1, recoveryPhase, total = 1) {
                MigrationPreviewProbe(this, requireOffline = false).runDriveRecovery(recoveryPhase, probeArguments)
            }
            finish(Activity.RESULT_OK, Bundle().apply { putInt("fixture_pid", Process.myPid()) })
            return
        }
        val migrationPhase = probeArguments.getString("migration_phase")
        if (migrationPhase != null) {
            runProbe(1, migrationPhase, total = 1) {
                MigrationPreviewProbe(this, requireOffline = migrationPhase in setOf("stage-reopen-offline",
                    "device-removal-queue-offline", "device-removal-old-reopen-offline"))
                    .runStaging(migrationPhase, probeArguments)
            }
            finish(Activity.RESULT_OK, Bundle().apply { putInt("fixture_pid", Process.myPid()) })
            return
        }
        val phase = probeArguments.getString("fixture_phase")
        if (phase != null) {
            runProbe(1, phase, total = 1) { FixtureSyncProbe(this, probeArguments).run(phase) }
            finish(Activity.RESULT_OK, Bundle().apply { putInt("fixture_pid", Process.myPid()) })
            return
        }
        runProbe(1, "restoredRecordingDecodes") {
            withFixture { history ->
                val original = targetContext.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() }
                history.restoreFrom { stage -> prepareRecording(stage, original) }

                val restored = history.audioFile(RECORDING_ID)
                check(restored.readBytes().contentEquals(original))
                check(history.voiceSnapshot().single().id == RECORDING_ID)
                verifyRestoredRecording(restored)
            }
        }
        runProbe(2, "malformedRecordingLeavesJournalEmpty") {
            withFixture { history ->
                val rejection = runCatching {
                    history.restoreFrom { stage -> prepareRecording(stage, byteArrayOf(8, 17, 29, 4)) }
                }.exceptionOrNull()
                check(rejection is IllegalArgumentException)
                check(rejection.message == "A backed-up recording could not be played on this device.")
                check(history.voiceSnapshot().isEmpty())
                check(!history.audioFile(RECORDING_ID).exists())
            }
        }
        val migration = MigrationPreviewProbe(this, probeArguments.getString("require_offline") == "true")
        runProbe(3, "seededMigrationPreviewPreservesJournal", check = migration::seededCheckpoint)
        runProbe(4, "driveV1RestorePreviewsLegacySave", check = migration::restoreV1)
        runProbe(5, "driveV2RestorePreviewsExactHistory", check = migration::restoreV2)
        runProbe(6, "damagedDriveObjectsLeaveJournalEmpty", check = migration::damagedBackups)
        runProbe(7, "restoreRechecksEmptyJournalBeforeCommit", check = migration::journalPopulatedDuringRestore)
        runProbe(8, "enrolledDriveRecoveryUsesSeparateValidatedStorage") { verifySeparateDriveRecovery(targetContext) }
        finish(Activity.RESULT_OK, Bundle())
    }

    private fun runProbe(number: Int, name: String, total: Int = 8, check: () -> Unit) {
        val status = Bundle().apply {
            putString("id", "ActivityLoggerRestoreProbe")
            putString("class", this@RestoreProbeInstrumentation.javaClass.name)
            putString("test", name)
            putInt("numtests", total)
            putInt("current", number)
        }
        sendStatus(1, status)
        val failure = runCatching(check).exceptionOrNull()
        if (failure == null) {
            sendStatus(0, status)
        } else {
            status.putString("stack", Log.getStackTraceString(failure))
            sendStatus(-2, status)
        }
    }

    private fun withFixture(check: (VoiceHistory) -> Unit) {
        val root = Files.createTempDirectory(targetContext.cacheDir.toPath(), "restore-probe-").toFile()
        try {
            check(VoiceHistory(RestoreProbeContext(targetContext, root)))
        } finally {
            root.deleteRecursively()
        }
    }

    private fun prepareRecording(stage: File, bytes: ByteArray): StagedJournal {
        val input = File(stage, "recordings/$RECORDING_ID.m4a").apply { writeBytes(bytes) }
        verifyRestoredRecording(input)
        return StagedJournal(listOf(StagedLog(BackupLog(RECORDING_ID, 1_000, "UTC", durationMillis = 500))))
    }

    private companion object {
        const val RECORDING_ID = "restore-fixture"
    }
}

/** Use fixture-only database paths on Android releases that delegate database creation to Context. */
private class RestoreProbeContext(context: Context, private val root: File) : ContextWrapper(context) {
    override fun getFilesDir(): File = root

    override fun getDatabasePath(name: String): File = File(root, name)

    override fun openOrCreateDatabase(name: String, mode: Int, factory: SQLiteDatabase.CursorFactory?): SQLiteDatabase =
        SQLiteDatabase.openOrCreateDatabase(getDatabasePath(name), factory)

    override fun openOrCreateDatabase(
        name: String,
        mode: Int,
        factory: SQLiteDatabase.CursorFactory?,
        errorHandler: DatabaseErrorHandler?,
    ): SQLiteDatabase = SQLiteDatabase.openOrCreateDatabase(getDatabasePath(name).path, factory, errorHandler)
}
