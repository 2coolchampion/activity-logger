package io.github.twocoolchampion.activitylogger

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.AtomicFile
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import java.io.File
import java.io.FileNotFoundException
import java.security.SecureRandom
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class ReplacementEnrollmentActivity : MainActivity() {
    internal override val replacementFixture by lazy {
        check(BuildConfig.ENABLE_REPLACEMENT_ENROLLMENT)
        ViewModelProvider(this, viewModelFactory {
            initializer { ReplacementEnrollmentModel(applicationContext) }
        })[ReplacementEnrollmentModel::class.java]
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        replacementFixture.receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        replacementFixture.receive(intent)
    }
}

internal class ReplacementEnrollmentModel(private val context: Context) : ViewModel() {
    private val pendingFile = AtomicFile(File(context.noBackupFilesDir, "replacement-enrollment.json"))
    private val journal = ReplacementJournal(context)
    val history = journal.history
    val autosave = NoteAutosave(history)
    val editorSession = NoteEditorSession()
    val waveforms = journal.waveforms
    val backup get() = journal.backup

    var origin by mutableStateOf("")
    var attempt by mutableStateOf<ReplacementAttempt?>(null)
        private set
    var enrolled by mutableStateOf<ReplacementEnrollment?>(null)
        private set
    var busy by mutableStateOf(true)
        private set
    var failure by mutableStateOf<String?>(null)
        private set
    var savedOnDevice by mutableStateOf(false)
        private set
    var cloudAccessRemoved by mutableStateOf(false)
        private set
    var recovered by mutableStateOf(emptyList<String>())
        private set
    var deletionConflicts by mutableStateOf(emptyList<ReplacementDeletionConflict>())
        private set

    private var returned: Intent? = null

    init {
        viewModelScope.launch {
            try {
                enrolled = withContext(Dispatchers.IO) { journal.enrollment() }
                if (enrolled != null) {
                    withContext(Dispatchers.IO) { pendingFile.delete() }
                    refreshRecovery()
                    return@launch
                }
                attempt = withContext(Dispatchers.IO) {
                    try {
                        ReplacementAttempt.read(JSONObject(pendingFile.readFully().toString(Charsets.UTF_8)))
                    } catch (_: FileNotFoundException) {
                        null
                    }
                }
                attempt?.let {
                    origin = it.origin
                    if (it.confirmed) failure = DOWNLOAD_FAILURE
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                failure = "Couldn’t load journal setup."
            } finally {
                busy = false
            }
            val callback = returned
            returned = null
            if (callback != null) receive(callback)
            else if (attempt?.reviewProof != null && attempt?.review == null) loadReview()
        }
    }

    fun begin(openBrowser: (String) -> Unit) {
        val existing = attempt
        if (busy || existing?.confirmed == true) return
        if (existing != null && (existing.expiresAtMs ?: Long.MAX_VALUE) > System.currentTimeMillis()) {
            openBrowser(existing.signInUrl)
            return
        }
        val connection = FixtureConnection.parse(origin, secret()) ?: run {
            failure = "Enter the private fixture’s HTTPS origin."
            return
        }
        perform("Couldn’t start browser sign-in.") {
            if (existing != null) clearAttempt()
            val started = withContext(Dispatchers.IO) { ReplacementClient(connection).start(installationId()) }
            persist(started)
            openBrowser(started.signInUrl)
        }
    }

    fun receive(intent: Intent) {
        val uri = intent.data ?: return
        if (intent.action != Intent.ACTION_VIEW || uri.scheme != "${context.packageName}.enrollment" ||
            uri.encodedAuthority != "callback" || uri.encodedPath !in listOf(null, "") || uri.fragment != null
        ) return
        if (busy) {
            returned = intent
            return
        }
        val current = attempt ?: return
        if (current.confirmed || enrolled != null || uri.getQueryParameters("requestId") != listOf(current.requestId)) return
        val proof = uri.getQueryParameters("reviewProof").singleOrNull() ?: return
        if (!REPLACEMENT_SECRET.matches(proof) || current.review != null) return
        loadReview(current.copy(reviewProof = proof))
    }

    private fun loadReview(current: ReplacementAttempt = checkNotNull(attempt)) {
        perform("Couldn’t verify browser sign-in.") {
            persist(current)
            try {
                val review = withContext(Dispatchers.IO) { client(current).review(current) }
                persist(current.copy(review = review))
            } catch (rejected: ReplacementRejected) {
                if (!rejected.terminalRequest) throw rejected
                restartSignIn()
            }
        }
    }

    fun join() {
        val reviewed = attempt?.takeIf { it.review != null } ?: return
        perform(DOWNLOAD_FAILURE) {
            var pending = reviewed
            if (!pending.confirmed) {
                pending = pending.copy(confirmed = true, credential = secret())
                persist(pending)
            }
            val review = checkNotNull(pending.review)
            val enrollment = ReplacementEnrollment(
                checkNotNull(FixtureConnection.parse(pending.origin, checkNotNull(pending.credential))),
                pending.installationId, review.journalId, review.journalName,
            )
            val enrolledClient = ReplacementClient(enrollment.connection)
            if (!isRedeemed(enrolledClient, enrollment)) {
                val attemptClient = client(pending)
                try {
                    if (pending.approval == null) {
                        val approval = withContext(Dispatchers.IO) { attemptClient.confirm(pending) }
                        pending = pending.copy(approval = approval)
                        persist(pending)
                    }
                    withContext(Dispatchers.IO) { attemptClient.redeem(pending, enrollment) }
                } catch (rejected: ReplacementRejected) {
                    if (!rejected.terminalRequest) throw rejected
                    // A replay can fail after redemption already committed with this credential.
                    if (!isRedeemed(enrolledClient, enrollment)) {
                        restartSignIn()
                        return@perform
                    }
                }
            }
            withContext(Dispatchers.IO) {
                val snapshot = enrolledClient.snapshot(enrollment.journalId)
                val pages = catchUp(enrolledClient, snapshot.cursor)
                journal.join(enrollment, snapshot, pages)
                pendingFile.delete()
            }
            enrolled = enrollment
            attempt = null
        }
    }

    private suspend fun isRedeemed(client: ReplacementClient, enrollment: ReplacementEnrollment): Boolean =
        withContext(Dispatchers.IO) {
            try {
                client.verifyEnrollment(enrollment)
                true
            } catch (rejected: ReplacementRejected) {
                if (!rejected.unauthorizedInstallation) throw rejected
                false
            }
        }

    private suspend fun restartSignIn() {
        clearAttempt()
        failure = "This sign-in couldn’t be completed. Continue in the browser to start again."
    }

    private suspend fun clearAttempt() {
        withContext(Dispatchers.IO) { pendingFile.delete() }
        attempt = null
    }

    fun cancel(exit: () -> Unit) {
        if (busy || attempt?.confirmed == true) return
        perform("Couldn’t clear journal setup.") {
            withContext(Dispatchers.IO) {
                attempt?.let {
                    try {
                        client(it).cancel(it)
                    } catch (_: java.io.IOException) {
                        // The attempt expires without a confirmation and its local proof is discarded.
                    }
                }
                pendingFile.delete()
            }
            attempt = null
            exit()
        }
    }

    fun retry(openBrowser: (String) -> Unit) {
        val current = attempt
        when {
            current?.confirmed == true -> join()
            current?.reviewProof != null -> loadReview()
            else -> begin(openBrowser)
        }
    }

    fun dismissDeletionConflicts() {
        val shown = deletionConflicts
        viewModelScope.launch {
            withContext(Dispatchers.IO) { journal.dismissDeletionConflicts(shown) }
            deletionConflicts = deletionConflicts - shown.toSet()
        }
    }

    suspend fun synchronize() {
        val enrollment = enrolled ?: return
        val client = ReplacementClient(enrollment.connection)
        while (!cloudAccessRemoved) {
            if (!editorBusy()) {
                try {
                    withContext(Dispatchers.IO) { sync(client) }
                    savedOnDevice = false
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (rejected: ReplacementRejected) {
                    cloudAccessRemoved = rejected.deviceRemoved
                    savedOnDevice = withContext(Dispatchers.IO) { journal.pending() }
                } catch (_: Exception) {
                    savedOnDevice = withContext(Dispatchers.IO) { journal.pending() }
                }
                refreshRecovery()
            }
            delay(2_000)
        }
    }

    private suspend fun refreshRecovery() {
        val (texts, conflicts) = withContext(Dispatchers.IO) { journal.recoveredText() to journal.conflictedDeletions() }
        recovered = texts
        deletionConflicts = conflicts
    }

    private suspend fun sync(client: ReplacementClient) {
        while (!editorBusy()) {
            currentCoroutineContext().ensureActive()
            val batch = journal.nextBatch() ?: break
            journal.acknowledge(batch, client.send(batch))
        }
        while (!editorBusy()) {
            currentCoroutineContext().ensureActive()
            val after = checkNotNull(journal.cursor())
            val page = client.changes(after)
            if (!journal.apply(after, page, ::editorBusy) || !page.more) return
        }
    }

    private suspend fun catchUp(client: ReplacementClient, from: String): List<ReplacementPage> = buildList {
        var cursor = from
        do {
            currentCoroutineContext().ensureActive()
            val page = client.changes(cursor)
            add(page)
            cursor = page.cursor
        } while (page.more)
    }

    private fun editorBusy() = editorSession.editor.value != null || editorSession.opening

    private fun perform(error: String, action: suspend () -> Unit) {
        if (busy) return
        busy = true
        failure = null
        viewModelScope.launch {
            try {
                action()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                failure = error
            } finally {
                busy = false
                val callback = returned
                returned = null
                if (callback != null) receive(callback)
            }
        }
    }

    private suspend fun persist(value: ReplacementAttempt) {
        withContext(Dispatchers.IO) {
            val output = pendingFile.startWrite()
            try {
                output.write(value.json().toString().toByteArray(Charsets.UTF_8))
                pendingFile.finishWrite(output)
            } catch (failure: Exception) {
                pendingFile.failWrite(output)
                throw failure
            }
        }
        attempt = value
    }

    private fun client(attempt: ReplacementAttempt) =
        ReplacementClient(checkNotNull(FixtureConnection.parse(attempt.origin, attempt.secret)))

    private fun installationId(): String {
        val prefs = context.getSharedPreferences("replacement-installation", Context.MODE_PRIVATE)
        return prefs.getString("id", null) ?: UUID.randomUUID().toString().also {
            check(prefs.edit().putString("id", it).commit())
        }
    }

    override fun onCleared() = autosave.closeWhenSaved(journal::close)

    private companion object {
        const val DOWNLOAD_FAILURE = "Couldn’t verify the accepted journal. Try again to finish joining."
        val random = SecureRandom()

        fun secret(): String = ByteArray(32).also(random::nextBytes).joinToString("") { "%02x".format(it) }
    }
}
