package io.github.twocoolchampion.activitylogger

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import java.io.IOException
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

class FirstPhoneStagingActivity : ComponentActivity() {
    private val setup by lazy {
        ViewModelProvider(
            this,
            viewModelFactory { initializer { FirstPhoneStaging(application) } },
        )[FirstPhoneStaging::class.java]
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.ENABLE_CLOUD_SYNC) {
            finish()
            return
        }
        enableEdgeToEdge()
        setup.open(intent.data)
        setContent {
            var activationReview by remember { mutableStateOf<MigrationStageCheckpoint?>(null) }
            var stopReview by remember { mutableStateOf<MigrationStageStop?>(null) }
            val attempt = setup.attempt
            val stage = setup.stage
            val discarded = stage?.stopping == MigrationStageStop.CANCELLED
            val preview = setup.preview
            val previewNotes = remember(preview) { preview?.let(::previewDisplayNotes).orEmpty() }
            val openSignIn: (String) -> Unit = { url ->
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            }
            JournalTheme(JournalAppearance.SYSTEM) {
                Scaffold { insets ->
                    LazyColumn(
                        Modifier.fillMaxSize().padding(insets).padding(20.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        item {
                            JournalBackButton(onClick = ::finish)
                            Text("Cloud sync", style = MaterialTheme.typography.headlineSmall)
                            Text(
                                "Your journal stays usable on this device. Recordings and Google Drive backups stay available."
                            )
                            setup.message?.let { Text(it) }
                            if (discarded)
                                Text(
                                    "Private upload discarded. Saved notes are still on this device."
                                )
                            when {
                                stage != null && !discarded ->
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        val activation = stage.activation
                                        val verified = stage.verified
                                        val stopping = stage.stopping
                                        when {
                                            stopping == MigrationStageStop.ROLLED_BACK ->
                                                Text("Local use restored")
                                            stopping == MigrationStageStop.DEVICE_REMOVED ->
                                                Text(
                                                    "Cloud access was removed. Saved notes are still on this device."
                                                )
                                            stopping?.awaitsConfirmation == true -> {
                                                Text(
                                                    if (
                                                        stopping ==
                                                            MigrationStageStop.CANCEL_PENDING
                                                    ) {
                                                        "Private upload discard pending"
                                                    } else "Return to local use pending"
                                                )
                                                Button(
                                                    onClick = setup::retryStop,
                                                    enabled = !setup.busy,
                                                ) {
                                                    Text("Check cloud status")
                                                }
                                            }
                                            activation?.cursor != null -> {
                                                Text("Journal activated")
                                                if (stage.pending) {
                                                    Button(
                                                        onClick = setup::syncPending,
                                                        enabled = !setup.busy,
                                                    ) {
                                                        Text("Sync pending notes")
                                                    }
                                                } else {
                                                    Text("No saves waiting to sync.")
                                                    Button(
                                                        onClick = setup::syncPending,
                                                        enabled = !setup.busy,
                                                    ) {
                                                        Text("Check for updates")
                                                    }
                                                }
                                                TextButton(
                                                    onClick = {
                                                        stopReview =
                                                            MigrationStageStop.ROLLBACK_PENDING
                                                    },
                                                    enabled = !setup.busy,
                                                ) {
                                                    Text("Return to local use")
                                                }
                                            }
                                            activation != null -> {
                                                Text("Activation pending")
                                                Button(
                                                    onClick = setup::checkActivation,
                                                    enabled = !setup.busy,
                                                ) {
                                                    Text("Check activation")
                                                }
                                            }
                                            verified != null && !stage.pending -> {
                                                Text("Private upload verified")
                                                Button(
                                                    onClick = { activationReview = verified },
                                                    enabled = !setup.busy,
                                                ) {
                                                    Text("Review activation")
                                                }
                                            }
                                            else -> {
                                                Text("Private upload pending")
                                                Button(
                                                    onClick = setup::upload,
                                                    enabled = !setup.busy,
                                                ) {
                                                    Text("Resume private upload")
                                                }
                                            }
                                        }
                                        if (stopping == null && activation != null && stage.pending)
                                            Text("Later saves are waiting to sync.")
                                        if (activation == null && stopping == null) {
                                            TextButton(
                                                onClick = {
                                                    stopReview = MigrationStageStop.CANCEL_PENDING
                                                },
                                                enabled = !setup.busy,
                                            ) {
                                                Text("Discard private upload")
                                            }
                                        }
                                        if (stage.hasRecoveredEdits)
                                            MigrationRecoveryButton(setup::recoveredEdits)
                                    }
                                attempt?.approval != null && preview != null ->
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text(
                                            "Review ${preview.notes.size} saved notes for ${attempt.journalId}"
                                        )
                                        Text(
                                            "Start uploads saved text, formatting and edit history, including text retained in earlier edits, to a private stage. Activation is a separate step."
                                        )
                                        Button(
                                            onClick = setup::authorizeUpload,
                                            enabled = !setup.busy,
                                        ) {
                                            Text("Start private upload")
                                        }
                                        TextButton(onClick = setup::cancel, enabled = !setup.busy) {
                                            Text("Cancel setup")
                                        }
                                    }
                                attempt != null ->
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Button(
                                            onClick = {
                                                if (attempt.approval != null) setup.refresh()
                                                else openSignIn(attempt.signInUrl)
                                            },
                                            enabled = !setup.busy,
                                        ) {
                                            Text(
                                                if (attempt.approval != null) "Refresh saved text"
                                                else "Open owner sign-in"
                                            )
                                        }
                                        TextButton(onClick = setup::cancel, enabled = !setup.busy) {
                                            Text("Cancel setup")
                                        }
                                    }
                                else ->
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text(
                                            "Sign in as owner to review your saved text notes before uploading them to a private stage."
                                        )
                                        Button(
                                            onClick = {
                                                setup.start(PRODUCTION_ORIGIN, openSignIn)
                                            },
                                            enabled = !setup.busy,
                                        ) {
                                            Text("Sign in as owner")
                                        }
                                    }
                            }
                        }
                        if ((stage == null || discarded) && preview != null)
                            items(previewNotes, key = { it.log.id }) { note ->
                                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        previewNoteTimestampLabel(note.log),
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    Text(
                                        note.log.text.ifEmpty { "Cleared saved note" },
                                        style = MaterialTheme.typography.bodyMedium,
                                    )
                                }
                            }
                    }
                }
                activationReview?.let { checkpoint ->
                    AlertDialog(
                        onDismissRequest = { activationReview = null },
                        title = { Text("Activate verified journal?") },
                        text = {
                            Text(
                                "Activate this verified text, formatting and edit history for approved sync access. Separate selected copies will stop being shared and stay available for owner cleanup."
                            )
                        },
                        confirmButton = {
                            TextButton(
                                onClick = {
                                    activationReview = null
                                    setup.activate(checkpoint)
                                },
                                enabled = !setup.busy,
                            ) {
                                Text("Activate journal")
                            }
                        },
                        dismissButton = {
                            TextButton(onClick = { activationReview = null }) {
                                Text("Keep private")
                            }
                        },
                    )
                }
                stopReview?.let { action ->
                    val rollback = action == MigrationStageStop.ROLLBACK_PENDING
                    AlertDialog(
                        onDismissRequest = { stopReview = null },
                        title = {
                            Text(
                                if (rollback) "Return to local use?" else "Discard private upload?"
                            )
                        },
                        text = {
                            Text(
                                if (rollback) {
                                    "Turning off cloud sync permanently closes cloud access for this journal (primary-journal). It cannot be re-enabled from the app without resetting or reconfiguring RELEASE_SYNC_JOURNAL on Cloudflare. Pending saves will be checked, your local notes stay on this device, and the cloud copy is kept for separate disposal."
                                } else {
                                    "Remove the private upload from the cloud. Your saved notes stay on this device."
                                }
                            )
                        },
                        confirmButton = {
                            TextButton(
                                onClick = {
                                    stopReview = null
                                    setup.stop(action)
                                },
                                enabled = !setup.busy,
                            ) {
                                Text(
                                    if (rollback) "Confirm return to local use"
                                    else "Confirm discard"
                                )
                            }
                        },
                        dismissButton = {
                            TextButton(onClick = { stopReview = null }) {
                                Text("Keep current setup")
                            }
                        },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (BuildConfig.ENABLE_CLOUD_SYNC) setup.open(intent.data)
    }

    override fun onResume() {
        super.onResume()
        if (BuildConfig.ENABLE_CLOUD_SYNC) setup.refreshOnResume()
    }
}

internal class FirstPhoneStaging(application: Application) : AndroidViewModel(application) {
    private val history = (application as ActivityLoggerApplication).voiceHistory
    private val store =
        application.getSharedPreferences("cloud-sync-setup", Application.MODE_PRIVATE)
    var attempt by mutableStateOf<FirstPhoneAttempt?>(null)
        private set

    var stage by mutableStateOf<MigrationStageStatus?>(null)
        private set

    var preview by mutableStateOf<TextMigrationPreview?>(null)
        private set

    var message by mutableStateOf<String?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    private var deferredCallback: Uri? = null
    private var refreshRequested = false

    fun open(callback: Uri?) {
        if (busy) {
            if (callback != null) deferredCallback = callback
            return
        }
        run {
            handleOpen(callback)
            if (stage?.stopping?.awaitsConfirmation == true) reconcileStop()
            else reconcileActivation()
        }
    }

    private fun handleOpen(callback: Uri?) {
        val saved = store.getString("attempt", null)?.let { FirstPhoneAttempt.read(JSONObject(it)) }
        val next =
            if (
                saved != null &&
                    saved.credential == null &&
                    callback?.scheme == STAGING_CALLBACK &&
                    callback.host == "callback" &&
                    callback.getQueryParameter("requestId") == saved.requestId
            ) {
                val approval = callback.getQueryParameter("approval")
                if (approval != null && stagingSecretPattern.matches(approval))
                    saved.copy(approval = approval).also(::persist)
                else saved
            } else saved
        attempt = next
        refreshState()
    }

    fun refresh() = run { refreshState() }

    fun refreshOnResume() {
        if (busy) refreshRequested = true else run(clearMessage = false) {}
    }

    fun start(origin: String, browser: (String) -> Unit) = run {
        val connection =
            checkNotNull(stagingConnection(origin, newStagingSecret())) {
                "Cloud sync origin is invalid."
            }
        val installationId =
            store.getString("installation", null)
                ?: UUID.randomUUID().toString().also {
                    check(store.edit().putString("installation", it).commit())
                }
        val started = FirstPhoneStagingClient(connection).start(installationId)
        persist(started)
        attempt = started
        withContext(Dispatchers.Main) { browser(started.signInUrl) }
    }

    fun cancel() = run {
        val current = checkNotNull(attempt)
        // If a committed confirmation is ambiguous, keep its credential until
        // setup can reconcile it, rather than losing the only path to resume.
        val client =
            FirstPhoneStagingClient(
                checkNotNull(stagingConnection(current.origin, current.attemptSecret))
            )
        client.cancel(current)
        clearAttempt()
        preview = null
        message = "Setup cancelled. Saved notes are still on this device."
    }

    fun authorizeUpload() = run {
        val checkpointId = checkNotNull(preview).checkpointId
        val current =
            checkNotNull(attempt).let { it.copy(credential = it.credential ?: newStagingSecret()) }
        persist(current)
        attempt = current
        val client =
            FirstPhoneStagingClient(
                checkNotNull(stagingConnection(current.origin, current.attemptSecret))
            )
        val connection = client.redeem(current)
        try {
            history.startMigrationUpload(checkpointId, connection, current.requestId)
        } catch (failure: IllegalStateException) {
            refreshState()
            throw failure
        }
        clearAttempt()
        refreshState()
        drain()
    }

    fun upload() = run { drain() }

    fun activate(checkpoint: MigrationStageCheckpoint) = run {
        checkNotNull(history.migrationStage).confirmActivation(checkpoint)
        refreshState()
        reconcileActivation()
        CloudSync.enqueueIfNeeded(getApplication(), history)
    }

    fun checkActivation() = run {
        reconcileActivation()
        CloudSync.enqueueIfNeeded(getApplication(), history)
    }

    fun syncPending() = run {
        val job = currentCoroutineContext().job
        synchronized(CloudSync.lock) {
            val outbox = checkNotNull(history.migrationStage)
            val current = outbox.status() ?: return@synchronized
            if (current.activation?.cursor == null || current.stopping != null) return@synchronized
            try {
                val client = outbox.client()
                outbox.sendPendingBatchesBlocking(client, live = true) { job.isActive }
                while (job.isActive) {
                    val latest = outbox.status() ?: break
                    if (latest.stopping != null) break
                    val cursor = latest.activation?.cursor ?: break
                    val page = client.changes(cursor)
                    history.applyPulledChanges(cursor, page)
                    if (!page.more || page.cursor == null || page.cursor == cursor) break
                }
            } catch (failure: MigrationStageRejected) {
                if (!outbox.recordDeviceRemovalIfRejected(failure)) throw failure
            } catch (_: IOException) {
                message = "Sync paused. Saved notes are still on this device."
            }
        }
    }

    fun stop(action: MigrationStageStop) = run {
        checkNotNull(history.migrationStage).requestStop(action)
        refreshState()
        reconcileStop()
        CloudSync.enqueueIfNeeded(getApplication(), history)
    }

    fun retryStop() = run {
        reconcileStop()
        CloudSync.enqueueIfNeeded(getApplication(), history)
    }

    private fun reconcileStop() {
        synchronized(CloudSync.lock) {
            val outbox = checkNotNull(history.migrationStage)
            val action = outbox.status()?.stopping?.takeIf { it.awaitsConfirmation } ?: return
            try {
                history.finishMigration(action)
            } catch (failure: MigrationStageRejected) {
                if (!outbox.recordDeviceRemovalIfRejected(failure)) throw failure
            } catch (_: IOException) {
                message = "Cloud reply interrupted. Saved notes are still on this device."
            }
        }
    }

    suspend fun recoveredEdits(): List<String> =
        withContext(Dispatchers.IO) { checkNotNull(history.migrationStage).recoveredEdits() }

    private fun reconcileActivation() {
        synchronized(CloudSync.lock) {
            val outbox = checkNotNull(history.migrationStage)
            val activation = outbox.status()?.activation ?: return
            if (activation.cursor != null) return
            val checkpoint = activation.checkpoint
            val cursor =
                try {
                    outbox.client().reconcileActivation(checkpoint) {
                        outbox.rejectActivation(checkpoint)
                    }
                } catch (failure: MigrationStageRejected) {
                    if (outbox.recordDeviceRemovalIfRejected(failure)) return
                    throw failure
                } catch (_: IOException) {
                    message = "Activation response interrupted. Your saves remain on this device."
                    return
                }
            outbox.recordActivation(checkpoint, cursor)
        }
    }

    private suspend fun drain() {
        val outbox = checkNotNull(history.migrationStage)
        check(outbox.status()?.activation == null) {
            "Activation has already been confirmed for this stage."
        }
        val client = outbox.client()
        outbox.clearVerification()
        while (true) {
            currentCoroutineContext().ensureActive()
            val batch = outbox.nextBatch()
            if (batch != null) {
                try {
                    client.send(batch)
                } catch (failure: MigrationStageRejected) {
                    if (outbox.recordDeviceRemovalIfRejected(failure)) return
                    throw failure
                } catch (_: IOException) {
                    message = "Private upload paused. Saved notes are still on this device."
                    return
                }
                outbox.acknowledge(batch)
                continue
            }
            val checkpoint = history.stagedMigrationCheckpoint() ?: continue
            client.verify(checkpoint)
            if (outbox.recordVerification(checkpoint)) break
        }
    }

    private fun refreshState() {
        val status = checkNotNull(history.migrationStage).status()
        stage = status
        preview =
            if (
                (status == null || status.stopping == MigrationStageStop.CANCELLED) &&
                    attempt?.approval != null
            ) {
                history.textMigrationCheckpoint().preview()
            } else null
    }

    private fun persist(value: FirstPhoneAttempt) {
        check(store.edit().putString("attempt", value.toJson().toString()).commit())
    }

    private fun clearAttempt() {
        check(store.edit().remove("attempt").commit())
        attempt = null
    }

    private fun run(clearMessage: Boolean = true, action: suspend () -> Unit) {
        if (busy) return
        busy = true
        if (clearMessage) message = null
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { action() }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                message = failure.message ?: "Cloud sync paused. Your saves remain on this device."
            } finally {
                try {
                    do {
                        refreshRequested = false
                        withContext(Dispatchers.IO) { refreshState() }
                    } while (refreshRequested)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    message = message ?: failure.message ?: "Could not reopen the private stage."
                } finally {
                    busy = false
                }
                deferredCallback?.let {
                    deferredCallback = null
                    open(it)
                }
            }
        }
    }
}

internal fun previewDisplayNotes(preview: TextMigrationPreview): List<MigrationNote> =
    preview.notes.sortedWith(
        compareByDescending<MigrationNote> { it.log.updatedAtMillis }.thenByDescending { it.log.id }
    )

internal fun previewNoteTimestampLabel(
    log: TextLog,
    zone: ZoneId = ZoneId.systemDefault(),
): String {
    val date = feedDateFormat.format(Instant.ofEpochMilli(log.updatedAtMillis).atZone(zone))
    return if (log.legacyUpdatedAt) "Last saved $date" else "Edited $date"
}

@Composable
private fun MigrationRecoveryButton(readEdits: suspend () -> List<String>) {
    var showRecovery by remember { mutableStateOf(false) }
    TextButton(onClick = { showRecovery = true }) { Text("Recover unsynced text") }
    if (!showRecovery) return

    val context = LocalContext.current
    var edits by remember { mutableStateOf(emptyList<String>()) }
    LaunchedEffect(Unit) { edits = readEdits() }
    AlertDialog(
        onDismissRequest = { showRecovery = false },
        title = { Text("Recover unsynced text") },
        text = {
            Column {
                Text(
                    "These saves are available here after the cloud accepted a different version or deleted the note."
                )
                LazyColumn(Modifier.heightIn(max = 280.dp)) {
                    items(edits) { text ->
                        Text(text)
                        TextButton(
                            onClick = {
                                context
                                    .getSystemService(ClipboardManager::class.java)
                                    .setPrimaryClip(ClipData.newPlainText("Unsynced edit", text))
                            }
                        ) {
                            Text("Copy unsynced text")
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { showRecovery = false }) { Text("Close") } },
    )
}
