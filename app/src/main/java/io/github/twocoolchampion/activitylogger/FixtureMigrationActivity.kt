package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class FixtureMigrationActivity : MainActivity() {
    internal override val migrationFixture by lazy {
        check(BuildConfig.ENABLE_FIXTURE_MIGRATION)
        ViewModelProvider(this, viewModelFactory {
            initializer {
                MigrationFixtureJournal(applicationContext, intent.getBooleanExtra(SEEDED, false),
                    intent.getBooleanExtra(STAGING, false), intent.getBooleanExtra(RECOVERY, false))
            }
        })[MigrationFixtureJournal::class.java]
    }

    internal companion object {
        private const val SEEDED = "seeded"
        private const val STAGING = "staging"
        private const val RECOVERY = "recovery"

        fun intent(context: Context, seeded: Boolean): Intent =
            Intent(context, FixtureMigrationActivity::class.java).putExtra(SEEDED, seeded)

        fun stagingIntent(context: Context): Intent = intent(context, seeded = true).putExtra(STAGING, true)

        fun recoveryIntent(context: Context): Intent = intent(context, seeded = false).putExtra(RECOVERY, true)
    }
}

/** Preview journals are per launch. Staging and enrolled recovery journals reopen across process restarts. */
internal class MigrationFixtureJournal(
    private val context: Context,
    private val seeded: Boolean,
    val staging: Boolean,
    val recovery: Boolean = false,
) : ViewModel() {
    private val root = when {
        staging -> File(context.noBackupFilesDir, STAGING_DIRECTORY)
        recovery -> File(context.noBackupFilesDir, RECOVERY_DIRECTORY).apply { mkdirs() }
        else -> Files.createTempDirectory(context.cacheDir.toPath(), "migration-fixture-").toFile()
    }
    private val liveRoot = if (recovery) File(root, "active-journal").apply { mkdirs() } else root
    private val audio by lazy { context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() } }
    val waveforms = VoiceWaveforms(File(root, "waveforms"))
    val history = VoiceHistory(MigrationFixtureContext(context, liveRoot), waveforms,
        enableMigrationStage = staging, enableEnrolledFixture = recovery)
    val autosave = NoteAutosave(history) { MigrationFixture.EDIT_GAP }
    val editorSession = NoteEditorSession()
    val title = when {
        recovery -> "Enrolled fixture journal"
        staging -> "Staged upload fixture journal"
        seeded -> "Seeded fixture journal"
        else -> "Restore fixture journal"
    }
    private val ready = MutableStateFlow(false)
    private var operation = 0L
    private var statusRequest = 0L
    private var retry: Job? = null
    private var finishRequest: Job? = null
    private var fenceAttempt = 0L
    private var retryDelayMillis = 3_000L
    private var prepared = false
    private var closed = false

    @Volatile
    var beforeFixtureDownload: (() -> Unit)? = null

    private val engine by lazy {
        BackupEngine(MigrationFixtureDrive(audio, includeRecoveryGeneration = recovery) { beforeFixtureDownload?.invoke() },
            liveRoot, history::audioFile)
    }
    private val driveRecovery by lazy { EnrolledDriveRecovery(context, File(root, "drive-recovery"), engine) }
    var enrolled by mutableStateOf(false)
        private set
    var joiningRecovery by mutableStateOf(false)
        private set
    var recoveryJoinFailure by mutableStateOf<String?>(null)
        private set
    var checkpoint: TextMigrationCheckpoint? = null
    var preview by mutableStateOf<TextMigrationPreview?>(null)
    var verificationFailure by mutableStateOf<String?>(null)
    var uploadStatus by mutableStateOf<MigrationStageStatus?>(null)
        private set
    var uploading by mutableStateOf(false)
        private set
    var controllingUpload by mutableStateOf(false)
        private set
    var uploadFailure by mutableStateOf<String?>(null)
        private set

    init {
        if (staging) viewModelScope.launch {
            combine(ready, history.feedVersion) { isReady, _ -> isReady }.collect { isReady ->
                if (isReady) {
                    refreshUploadStatus()
                    resumeSync()
                }
            }
        }
    }

    @Synchronized
    fun prepare() {
        check(!closed)
        if (prepared) return
        if (staging) {
            synchronized(stagingInitialization) {
                val ready = File(root, "seed-complete")
                if (!ready.exists()) {
                    // This directory is owned by the staging fixture. It is not opened for edits until seeding finishes.
                    check(root.deleteRecursively() && root.mkdirs())
                    restore(generations().single { it.folderId == "fixture-v1" }) { it() }
                    MigrationFixture.seed(history, audio = null, now = System.currentTimeMillis())
                    val created = MigrationFixture.CREATED + 120_000L
                    check(history.saveNote(NoteEditor(MigrationFixture.STAGING_DELETE_ID, MigrationFixture.STAGING_DELETE_TEXT,
                        created, MigrationFixture.ZONE, draft = false), done = true, atMillis = created))
                    check(ready.createNewFile())
                }
            }
            history.open()
            uploadStatus = checkNotNull(history.migrationStage).status()
        } else if (recovery) {
            preparePriorFixture()
            history.open()
            enrolled = history.enrolledFixtureCheckpoint() != null
        } else if (seeded) MigrationFixture.seed(history, audio, System.currentTimeMillis()) else history.open()
        prepared = true
        ready.value = true
    }

    private fun preparePriorFixture() {
        val prior = File(root, "older-local-copy")
        if (prior.isDirectory) return
        val pending = Files.createTempDirectory(root.toPath(), "prior-journal-").toFile()
        try {
            val older = VoiceHistory(MigrationFixtureContext(context, pending))
            try {
                val date = MigrationFixture.CREATED
                check(older.saveNote(NoteEditor(MigrationFixture.FORMATTED_ID, MigrationFixture.OLDER_LOCAL_TEXT,
                    date, MigrationFixture.ZONE, draft = false), done = true, atMillis = date))
                check(older.saveNote(NoteEditor(MigrationFixture.PRE_SYNC_ID, MigrationFixture.PRE_SYNC_TEXT,
                    date, MigrationFixture.ZONE, draft = false), done = true, atMillis = date))
                older.moveToTrash(MigrationFixture.PRE_SYNC_ID, System.currentTimeMillis())
                older.deletePermanently(setOf(MigrationFixture.PRE_SYNC_ID))
                check(older.getNote(MigrationFixture.PRE_SYNC_ID) == null)
            } finally {
                older.close()
            }
            Files.move(pending.toPath(), prior.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } finally {
            pending.deleteRecursively()
        }
    }

    fun joinRecoveryFixture(connection: FixtureConnection) {
        check(recovery)
        if (enrolled || joiningRecovery) return
        joiningRecovery = true
        recoveryJoinFailure = null
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val checkpoint = EnrolledFixtureReader(connection).verifiedCheckpoint()
                    currentCoroutineContext().ensureActive()
                    installRecoveryFixture(checkpoint)
                }
                enrolled = true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                recoveryJoinFailure = failure.message ?: "The fixture checkpoint could not be verified."
            } finally {
                joiningRecovery = false
            }
        }
    }

    @Synchronized
    private fun installRecoveryFixture(checkpoint: VerifiedFixtureCheckpoint) {
        check(!closed)
        history.installEnrolledFixture(checkpoint)
    }

    fun inspectRecovery(generation: BackupGeneration): List<RecoveredDriveEntry> {
        val accepted = checkNotNull(history.enrolledFixtureCheckpoint())
        return driveRecovery.inspect(generation, accepted.accepted, accepted.retired)
    }

    fun generations(): List<BackupGeneration> = engine.generations()

    @Synchronized
    fun restore(generation: BackupGeneration, activateWith: (() -> Unit) -> Unit) {
        check(!closed && !recovery)
        history.restoreGeneration(generation, activateWith) { engine }
    }

    fun discardPreview() {
        checkpoint = null
        preview = null
        verificationFailure = null
    }

    private suspend fun refreshUploadStatus() {
        val stage = history.migrationStage ?: return
        if (uploading || controllingUpload) return
        val request = ++statusRequest
        val current = operation
        val status = withContext(Dispatchers.IO) { stage.status() }
        if (!uploading && !controllingUpload && current == operation && request == statusRequest) uploadStatus = status
    }

    fun upload(connection: FixtureConnection? = null) {
        if (uploadStatus?.activation != null) return
        val previewId = preview?.checkpointId
        runUpload("The fixture could not confirm the upload.") {
            val stage = checkNotNull(history.migrationStage)
            if (connection != null) {
                MigrationStageClient(connection, session = "").checkConnection()
                history.startMigrationUpload(checkNotNull(previewId), connection)
                val started = stage.status()
                withContext(Dispatchers.Main) { uploadStatus = started }
            }
            stage.resumeStaging()
            val client = stage.client()
            stage.clearVerification()
            while (!stage.stopRequested()) {
                sendPending(stage, client, live = false)
                currentCoroutineContext().ensureActive()
                if (stage.stopRequested()) break
                val checkpoint = history.stagedMigrationCheckpoint() ?: continue
                client.verify(checkpoint)
                if (stage.recordVerification(checkpoint)) break
            }
        }
    }

    fun activate(checkpoint: MigrationStageCheckpoint) {
        runUpload("The fixture could not confirm activation.") {
            val stage = checkNotNull(history.migrationStage)
            stage.confirmActivation(checkpoint)
            reconcileAndSync(stage, MigrationActivation(checkpoint, cursor = null))
        }
    }

    fun pauseUpload() = controlUpload { it.pause() }

    fun requestUploadStop(action: MigrationStageStop) = controlUpload { it.requestStop(action) }

    private fun controlUpload(action: (MigrationStageStore) -> Unit) {
        if (controllingUpload) return
        controllingUpload = true
        viewModelScope.launch {
            try {
                val stage = checkNotNull(history.migrationStage)
                uploadStatus = withContext(Dispatchers.IO) {
                    action(stage)
                    stage.status()
                }
                uploadFailure = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                uploadFailure = failure.message ?: "The migration request could not be saved."
            } finally {
                controllingUpload = false
            }
            resumeSync()
        }
    }

    fun resumeSync() {
        val status = uploadStatus ?: return
        when (status.stopping) {
            MigrationStageStop.CANCEL_PENDING, MigrationStageStop.ROLLBACK_PENDING -> {
                if (uploading) {
                    fenceWhileUploading(status.stopping)
                    return
                }
                if (finishRequest != null) return
                runUpload("The fixture could not confirm the recorded request.") {
                    finishMigration(checkNotNull(history.migrationStage), status.stopping)
                }
                return
            }
            null -> Unit
            else -> return
        }
        val activation = status.activation ?: return
        if (activation.cursor != null && !status.pending) return
        runUpload("The fixture could not confirm sync.") {
            reconcileAndSync(checkNotNull(history.migrationStage), activation)
        }
    }

    private fun fenceWhileUploading(action: MigrationStageStop) {
        if (fenceAttempt == operation || finishRequest != null) return
        fenceAttempt = operation
        finishRequest = viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val client = checkNotNull(history.migrationStage).client()
                    if (action == MigrationStageStop.CANCEL_PENDING) client.cancel() else client.rollback()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // The existing operation still owns the SQLite outbox. Once it releases
                // the slot, reconcile from the server's recorded outcome.
            } finally {
                finishRequest = null
            }
            resumeSync()
        }
    }

    private fun finishMigration(stage: MigrationStageStore, action: MigrationStageStop) {
        val client = stage.client()
        when (action) {
            MigrationStageStop.CANCEL_PENDING -> {
                client.cancel()
                stage.completeCancellation()
            }
            MigrationStageStop.ROLLBACK_PENDING -> {
                val rollback = client.rollback()
                stage.pendingBatch()?.let { batch ->
                    client.reconcile(batch)?.let { stage.acknowledge(batch, it.deletedRevision, it.conflictRevision) }
                }
                history.completeMigrationRollback(rollback)
            }
            else -> error("Expected a cancellation or rollback request.")
        }
    }

    private suspend fun reconcileAndSync(stage: MigrationStageStore, activation: MigrationActivation) {
        val client = stage.client()
        val checkpoint = activation.checkpoint
        if (activation.cursor == null) {
            val cursor = try {
                client.activation(checkpoint) ?: client.activate(checkpoint)
            } catch (rejected: MigrationStageRejected) {
                if (rejected.reason == "checkpoint_changed" && client.stillStaged()) stage.rejectActivation(checkpoint)
                throw rejected
            }
            stage.recordActivation(checkpoint, cursor)
        }
        sendPending(stage, client, live = true)
    }

    private suspend fun sendPending(stage: MigrationStageStore, client: MigrationStageClient, live: Boolean) {
        while (true) {
            currentCoroutineContext().ensureActive()
            val batch = stage.nextBatch() ?: return
            if (stage.stopRequested()) return
            val receipt = client.send(batch, live)
            stage.acknowledge(batch, receipt.deletedRevision, receipt.conflictRevision)
        }
    }

    suspend fun recoveredEdits(): List<String> = withContext(Dispatchers.IO) {
        checkNotNull(history.migrationStage).recoveredEdits()
    }

    private fun runUpload(fallback: String, action: suspend () -> Unit) {
        if (uploading || controllingUpload) return
        retry?.cancel()
        retry = null
        val current = ++operation
        val statusBeforeStop = uploadStatus?.stopping
        if (statusBeforeStop?.awaitsConfirmation == true) fenceAttempt = current
        uploading = true
        uploadFailure = null
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { action() }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (failure is MigrationStageRejected && failure.reason == "device_removed") {
                    val recorded = withContext(Dispatchers.IO) { checkNotNull(history.migrationStage).recordDeviceRemoval() }
                    if (!recorded) uploadFailure = failure.message
                } else {
                    uploadFailure = failure.message ?: fallback
                }
            } finally {
                val feedVersion = history.feedVersion.value
                try {
                    if (!controllingUpload) {
                        val request = ++statusRequest
                        val status = withContext(Dispatchers.IO) { checkNotNull(history.migrationStage).status() }
                        if (!controllingUpload && request == statusRequest) uploadStatus = status
                    }
                } finally {
                    uploading = false
                }
                // A feed event emitted while the operation held the slot may have
                // skipped resume. Read its committed outbox state before going idle.
                if (history.feedVersion.value != feedVersion) refreshUploadStatus()
            }
            if (current != operation) return@launch
            // Retry an interrupted confirmed activation or live write while the journal is open.
            val stopping = uploadStatus?.stopping
            if (uploadFailure == null || (stopping?.awaitsConfirmation == true && statusBeforeStop != stopping)) {
                retryDelayMillis = 3_000L
                resumeSync()
            } else if (uploadStatus?.activation != null || stopping?.awaitsConfirmation == true) {
                retry = viewModelScope.launch {
                    delay(retryDelayMillis)
                    retryDelayMillis = (retryDelayMillis * 2).coerceAtMost(30_000L)
                    retry = null
                    resumeSync()
                }
            }
        }
    }

    override fun onCleared() {
        autosave.closeWhenSaved {
            synchronized(this) {
                closed = true
                history.close()
                if (!staging && !recovery) root.deleteRecursively()
            }
        }
    }

    companion object {
        const val STAGING_DIRECTORY = "migration-staging-journal"
        const val RECOVERY_DIRECTORY = "migration-enrolled-recovery"
        private val stagingInitialization = Any()
    }
}

internal class MigrationFixtureContext(context: Context, private val root: File) : ContextWrapper(context) {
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
