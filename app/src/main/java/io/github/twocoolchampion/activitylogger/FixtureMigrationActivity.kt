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
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import java.io.File
import java.nio.file.Files

class FixtureMigrationActivity : MainActivity() {
    internal override val migrationFixture by lazy {
        check(BuildConfig.ENABLE_FIXTURE_MIGRATION)
        ViewModelProvider(this, viewModelFactory {
            initializer { MigrationFixtureJournal(applicationContext, intent.getBooleanExtra(SEEDED, false)) }
        })[MigrationFixtureJournal::class.java]
    }

    internal companion object {
        private const val SEEDED = "seeded"

        fun intent(context: Context, seeded: Boolean): Intent =
            Intent(context, FixtureMigrationActivity::class.java).putExtra(SEEDED, seeded)
    }
}

/** A new isolated database, recordings directory, editor session, and asset-backed Drive per launch. */
internal class MigrationFixtureJournal(context: Context, private val seeded: Boolean) : ViewModel() {
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "migration-fixture-").toFile()
    private val audio by lazy { context.assets.open(MigrationFixture.TONE_ASSET).use { it.readBytes() } }
    val waveforms = VoiceWaveforms(File(root, "waveforms"))
    val history = VoiceHistory(MigrationFixtureContext(context, root), waveforms)
    val autosave = NoteAutosave(history) { MigrationFixture.EDIT_GAP }
    val editorSession = NoteEditorSession()
    val title = if (seeded) "Seeded fixture journal" else "Restore fixture journal"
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

    @Synchronized
    fun prepare() {
        check(!closed)
        if (prepared) return
        if (seeded) MigrationFixture.seed(history, audio, System.currentTimeMillis()) else history.open()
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

    override fun onCleared() {
        autosave.closeWhenSaved {
            synchronized(this) {
                closed = true
                history.close()
                root.deleteRecursively()
            }
        }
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
