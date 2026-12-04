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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class FixtureMigrationActivity : MainActivity() {
    internal override val migrationFixture by lazy {
        check(BuildConfig.ENABLE_FIXTURE_MIGRATION)
        ViewModelProvider(this, viewModelFactory {
            initializer {
                MigrationFixtureJournal(applicationContext, intent.getBooleanExtra(SEEDED, false),
                    intent.getBooleanExtra(STAGING, false))
            }
        })[MigrationFixtureJournal::class.java]
    }

    internal companion object {
        private const val SEEDED = "seeded"
        private const val STAGING = "staging"

        fun intent(context: Context, seeded: Boolean): Intent =
            Intent(context, FixtureMigrationActivity::class.java).putExtra(SEEDED, seeded)

        fun stagingIntent(context: Context): Intent = intent(context, seeded = true).putExtra(STAGING, true)
    }
}

/** Preview journals are per launch. The explicitly selected staging journal reopens across process restarts. */
internal class MigrationFixtureJournal(context: Context, private val seeded: Boolean, val staging: Boolean) : ViewModel() {
    private val root = if (staging) File(context.noBackupFilesDir, STAGING_DIRECTORY)
        else Files.createTempDirectory(context.cacheDir.toPath(), "migration-fixture-").toFile()
    private val audio by lazy { context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() } }
    val waveforms = VoiceWaveforms(File(root, "waveforms"))
    val history = VoiceHistory(MigrationFixtureContext(context, root), waveforms, enableMigrationStage = staging)
    val autosave = NoteAutosave(history) { MigrationFixture.EDIT_GAP }
    val editorSession = NoteEditorSession()
    val title = when {
        staging -> "Staged upload fixture journal"
        seeded -> "Seeded fixture journal"
        else -> "Restore fixture journal"
    }
    private var prepared = false
    private var closed = false

    @Volatile
    var beforeFixtureDownload: (() -> Unit)? = null

    private val engine by lazy {
        BackupEngine(MigrationFixtureDrive(audio) { beforeFixtureDownload?.invoke() }, root, history::audioFile)
    }
    var checkpoint: TextMigrationCheckpoint? = null
    var preview by mutableStateOf<TextMigrationPreview?>(null)
    var verificationFailure by mutableStateOf<String?>(null)
    var uploadStatus by mutableStateOf<MigrationStageStatus?>(null)
        private set
    var uploading by mutableStateOf(false)
        private set
    var uploadFailure by mutableStateOf<String?>(null)
        private set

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
        } else if (seeded) MigrationFixture.seed(history, audio, System.currentTimeMillis()) else history.open()
        prepared = true
    }

    fun generations(): List<BackupGeneration> = engine.generations()

    @Synchronized
    fun restore(generation: BackupGeneration, activateWith: (() -> Unit) -> Unit) {
        check(!closed)
        history.restoreGeneration(generation, activateWith) { engine }
    }

    fun discardPreview() {
        checkpoint = null
        preview = null
        verificationFailure = null
    }

    suspend fun refreshUploadStatus() {
        val stage = history.migrationStage ?: return
        if (!uploading) {
            val status = withContext(Dispatchers.IO) { stage.status() }
            if (!uploading) uploadStatus = status
        }
    }

    fun upload(connection: FixtureConnection? = null) {
        val stage = checkNotNull(history.migrationStage)
        if (uploading) return
        val previewId = preview?.checkpointId
        uploading = true
        uploadFailure = null
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    if (connection != null) {
                        MigrationStageClient(connection, session = "").checkConnection()
                        history.startMigrationUpload(checkNotNull(previewId), connection)
                    }
                    val client = stage.client()
                    stage.clearVerification()
                    while (true) {
                        ensureActive()
                        val batch = stage.nextBatch()
                        if (batch != null) {
                            client.send(batch)
                            stage.acknowledge(batch)
                            continue
                        }
                        val checkpoint = history.stagedMigrationCheckpoint() ?: continue
                        client.verify(checkpoint)
                        if (stage.recordVerification(checkpoint)) break
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                uploadFailure = failure.message ?: "The fixture could not confirm the upload."
            } finally {
                uploading = false
                refreshUploadStatus()
            }
        }
    }

    override fun onCleared() {
        autosave.closeWhenSaved {
            synchronized(this) {
                closed = true
                history.close()
                if (!staging) root.deleteRecursively()
            }
        }
    }

    companion object {
        const val STAGING_DIRECTORY = "migration-staging-journal"
        private val stagingInitialization = Any()
    }
}

private class MigrationFixtureContext(context: Context, private val root: File) : ContextWrapper(context) {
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
