package io.github.twocoolchampion.activitylogger

import android.accounts.AccountManager
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun BackupScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state = remember(context) { DriveBackupState(context.applicationContext) }
    val repository = remember(context) { VoiceHistory.get(context) }
    var status by remember(context) { mutableStateOf(state.snapshot(null)) }
    var connection by remember(context) { mutableStateOf(BackupConnection.current(context)) }
    var confirmMetered by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var workingMessage by remember { mutableStateOf("Working…") }
    var message by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf(false) }
    var generations by remember { mutableStateOf<List<BackupGeneration>?>(null) }
    var selection by remember { mutableStateOf<BackupGeneration?>(null) }
    var restoreBlockers by remember { mutableStateOf<RestoreEligibility?>(null) }
    var failedRemoval by remember { mutableStateOf<FailedRestoreRecording?>(null) }
    var switchAccount by remember { mutableStateOf(false) }
    var folders by remember { mutableStateOf<List<RemoteBackupFile>?>(null) }
    val date = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }
    val screenScroll = rememberScrollState()

    LaunchedEffect(working, workingMessage) {
        if (working && workingMessage != "Working…") screenScroll.scrollTo(0)
    }

    LaunchedEffect(context) {
        while (true) {
            connection = BackupConnection.current(context)
            status = withContext(Dispatchers.IO) { state.journalStatus(repository) }
            delay(1_250)
        }
    }

    fun runOnIo(progress: String = "Working…", action: suspend () -> Unit) {
        scope.launch {
            workingMessage = progress
            working = true
            message = null
            error = false
            try {
                withContext(Dispatchers.IO) { action() }
                status = withContext(Dispatchers.IO) { state.journalStatus(repository) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (blocked: RestoreBlockedException) {
                restoreBlockers = blocked.eligibility
            } catch (failure: Exception) {
                error = true
                message = DriveBackup.errorMessage(failure)
            } finally {
                working = false
                workingMessage = "Working…"
            }
        }
    }

    fun startBackup(allowMetered: Boolean) {
        runOnIo {
            DriveBackup.requestSoon(context, forceVerify = true, allowMetered = allowMetered)
        }
    }

    fun authorizationComplete(result: AuthorizationResult) {
        generations = null
        folders = null
        runOnIo { DriveBackup.connect(context.applicationContext, result) }
    }

    val authorizationLauncher =
        rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) {
            result ->
            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                working = false
                message = "Google Drive was not connected."
            } else {
                val authorization =
                    runCatching {
                            Identity.getAuthorizationClient(context)
                                .getAuthorizationResultFromIntent(result.data!!)
                        }
                        .getOrNull()
                if (authorization == null) {
                    working = false
                    error = true
                    message =
                        "Google Drive authorization failed. Check your Google account and app setup."
                } else {
                    authorizationComplete(authorization)
                }
            }
        }

    fun authorize(email: String? = state.email) {
        working = true
        error = false
        message = null
        Identity.getAuthorizationClient(context)
            .authorize(DriveBackup.authorizationRequest(email))
            .addOnSuccessListener { result ->
                val resolution = result.pendingIntent
                if (result.hasResolution() && resolution != null) {
                    authorizationLauncher.launch(IntentSenderRequest.Builder(resolution).build())
                } else {
                    authorizationComplete(result)
                }
            }
            .addOnFailureListener {
                working = false
                error = true
                message =
                    "Could not connect Google Drive. Check Play Services, your Google account, and this build's Android OAuth registration."
            }
    }

    val accountPicker =
        rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result
            ->
            val email = result.data?.getStringExtra(AccountManager.KEY_ACCOUNT_NAME)
            if (result.resultCode == Activity.RESULT_OK && !email.isNullOrBlank()) authorize(email)
        }

    Scaffold { insets ->
        Column(
            modifier =
                Modifier.fillMaxSize().padding(insets).verticalScroll(screenScroll).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                JournalBackButton(enabled = !working, onClick = onBack)
                Text(
                    "Backup and restore",
                    style = MaterialTheme.typography.headlineSmall,
                    modifier = Modifier.weight(1f),
                )
            }
            if (working) {
                Text(workingMessage)
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }

            val account = status.accountName
            if (account == null) {
                Text("Connect Google Drive to back up logs or restore a previous backup.")
                Text(
                    "Activity Logger uses a dedicated folder and can access the files it creates there."
                )
                Button(onClick = { authorize() }, enabled = !working) {
                    Text("Connect Google Drive")
                }
            } else {
                Text("Connected to $account")
                status.accountEmail?.takeIf { it != account }?.let { Text(it) }
                Text("Backup folder · ${status.folderName ?: "Activity Logger Backups"}")
                OutlinedButton(
                    enabled = !working,
                    onClick = {
                        runOnIo {
                            val choices = DriveBackup.linkedDrive(context, state).writableFolders()
                            scope.launch { folders = choices }
                        }
                    },
                ) {
                    Text("Change backup folder")
                }
                val last = status.lastBackupMillis
                Text(
                    if (last > 0) "Last verified backup: ${date.format(Date(last))}"
                    else "No verified backup on this device yet."
                )
                status.pendingCount?.let { pending ->
                    Text("$pending local changes awaiting backup.")
                }
                if (status.status.isNotBlank()) Text(status.status)

                Button(
                    enabled = !working,
                    onClick = {
                        connection = BackupConnection.current(context)
                        if (connection.internet && !connection.unmetered) confirmMetered = true
                        else startBackup(allowMetered = false)
                    },
                ) {
                    Text("Back up now")
                }

                Text(connection.description)
                Text("Automatic backups use an unmetered connection.")
                TextButton(
                    enabled = !working,
                    onClick = {
                        val pending = status.pendingCount
                        runOnIo {
                            val report =
                                BackupDiagnostics(context)
                                    .report(
                                        state,
                                        BackupConnection.current(context),
                                        DriveBackup.workSummary(context),
                                        pending,
                                    )
                            scope.launch {
                                context
                                    .getSystemService(ClipboardManager::class.java)
                                    .setPrimaryClip(
                                        ClipData.newPlainText(
                                            "Activity Logger backup diagnostics",
                                            report,
                                        )
                                    )
                                message = "Backup diagnostics copied."
                            }
                        }
                    },
                ) {
                    Text("Copy backup diagnostics")
                }
                OutlinedButton(
                    enabled = !working,
                    onClick = {
                        runOnIo {
                            val available = DriveBackup.engine(context, state).generations()
                            scope.launch { generations = available }
                        }
                    },
                ) {
                    Text("Restore from Google Drive")
                }

                generations?.let { available ->
                    BackupGenerationList(available, working, date) { generation ->
                        runOnIo {
                            repository.restoreEligibility().requireEmpty()
                            scope.launch { selection = generation }
                        }
                    }
                }

                TextButton(enabled = !working, onClick = { authorize() }) {
                    Text("Reconnect Google Drive")
                }
                TextButton(enabled = !working, onClick = { switchAccount = true }) {
                    Text("Switch Google account")
                }
                TextButton(
                    enabled = !working,
                    onClick = {
                        DriveBackup.disconnect(context)
                        status = state.snapshot(null)
                        generations = null
                        message = null
                    },
                ) {
                    Text("Disconnect")
                }
            }
            message?.let {
                Text(
                    it,
                    color =
                        if (error) MaterialTheme.colorScheme.error
                        else MaterialTheme.colorScheme.onSurface,
                )
            }
            Text("Deleting a local log does not remove it from earlier Drive backups.")
        }
    }

    if (confirmMetered) {
        AlertDialog(
            onDismissRequest = { confirmMetered = false },
            title = { Text("Back up on a metered connection?") },
            text = { Text("This backup may use mobile data, including for voice recordings.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmMetered = false
                        startBackup(allowMetered = true)
                    }
                ) {
                    Text("Use this connection")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        confirmMetered = false
                        startBackup(allowMetered = false)
                    }
                ) {
                    Text("Wait for Wi-Fi")
                }
            },
        )
    }
    if (switchAccount) {
        AlertDialog(
            onDismissRequest = { switchAccount = false },
            title = { Text("Switch Google account?") },
            text = {
                Text(
                    "Future backups of your local journal will go to the account you choose. Backups in your previous account will still be there."
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        switchAccount = false
                        accountPicker.launch(
                            AccountManager.newChooseAccountIntent(
                                null,
                                null,
                                arrayOf("com.google"),
                                null,
                                null,
                                null,
                                null,
                            )
                        )
                    }
                ) {
                    Text("Continue")
                }
            },
            dismissButton = { TextButton(onClick = { switchAccount = false }) { Text("Cancel") } },
        )
    }
    folders?.let { choices ->
        FolderPicker(choices, onDismiss = { folders = null }) { folderId, newName ->
            folders = null
            runOnIo {
                synchronized(DriveBackup.lock) {
                    val folder =
                        if (newName != null || folderId != null) {
                            val drive = DriveBackup.linkedDrive(context, state)
                            if (newName != null) drive.createFolder(newName)
                            else drive.destination(checkNotNull(folderId))
                        } else null
                    state.setDestination(folder)
                }
                DriveBackup.requestSoon(context, forceVerify = true)
                scope.launch { generations = null }
            }
        }
    }

    selection?.let { chosen ->
        ConfirmBackupRestore(chosen, onDismiss = { selection = null }) {
            selection = null
            runOnIo("Verifying and restoring backup…") {
                val operation = currentCoroutineContext()
                val accountId = state.accountId
                val destinationRevision = state.destinationRevision
                repository.restoreGeneration(
                    chosen,
                    activateWith = { activate ->
                        synchronized(DriveBackup.lock) {
                            operation.ensureActive()
                            check(
                                state.accountId == accountId &&
                                    state.destinationRevision == destinationRevision
                            ) {
                                "The linked Google Drive account or backup folder changed."
                            }
                            activate()
                            state.updateStatus("Restore verified. Your local journal is ready.")
                        }
                    },
                ) {
                    operation.ensureActive()
                    DriveBackup.engine(context, state) { operation.isActive }
                }
                scope.launch { message = "Restored and verified ${chosen.count} logs." }
            }
        }
    }

    if (failedRemoval == null)
        restoreBlockers?.let { blockers ->
            AlertDialog(
                onDismissRequest = { restoreBlockers = null },
                title = { Text("Local journal blocks restore") },
                text = {
                    Column(
                        Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        blockers.reasons.forEach { Text(it) }
                        blockers.failedRecordings.forEach { recording ->
                            HorizontalDivider()
                            Text(
                                date.format(Date(recording.startedAtMillis)),
                                style = MaterialTheme.typography.titleSmall,
                            )
                            if (recording.hasRetainedData) {
                                Text(
                                    "Local audio or recording segments remain and may be recoverable."
                                )
                            } else {
                                Text("This failed attempt left an empty entry.")
                            }
                            TextButton(onClick = { failedRemoval = recording }) {
                                Text(
                                    if (recording.hasRetainedData) "Delete failed recording"
                                    else "Remove empty entry"
                                )
                            }
                        }
                    }
                },
                confirmButton = {
                    TextButton(onClick = { restoreBlockers = null }) { Text("Close") }
                },
            )
        }

    failedRemoval?.let { recording ->
        AlertDialog(
            onDismissRequest = { failedRemoval = null },
            title = {
                Text(
                    if (recording.hasRetainedData) "Delete failed recording?"
                    else "Remove empty entry?"
                )
            },
            text = {
                val captured = date.format(Date(recording.startedAtMillis))
                Text(
                    if (recording.hasRetainedData) {
                        "This permanently deletes the local audio and segments from the failed recording dated $captured."
                    } else {
                        "This removes the empty entry for the failed recording dated $captured."
                    }
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        failedRemoval = null
                        restoreBlockers = null
                        runOnIo {
                            repository.removeFailedRecording(recording)
                            val remaining = repository.restoreEligibility()
                            scope.launch {
                                restoreBlockers = remaining.takeIf { it.reasons.isNotEmpty() }
                                message = "Failed recording removed."
                            }
                        }
                    }
                ) {
                    Text(if (recording.hasRetainedData) "Delete recording" else "Remove entry")
                }
            },
            dismissButton = { TextButton(onClick = { failedRemoval = null }) { Text("Cancel") } },
        )
    }
}

@Composable
internal fun BackupGenerationList(
    generations: List<BackupGeneration>,
    working: Boolean,
    date: DateFormat,
    onSelect: (BackupGeneration) -> Unit,
) {
    HorizontalDivider()
    Text("Backup generations", style = MaterialTheme.typography.titleMedium)
    if (generations.isEmpty()) Text("No backup generations were found.")
    for (generation in generations) {
        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            enabled = !working,
            onClick = { onSelect(generation) },
        ) {
            Text(
                "${date.format(Date(generation.date))} · ${generation.count} logs" +
                    generation.folderName.takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
            )
        }
    }
}

@Composable
internal fun ConfirmBackupRestore(
    generation: BackupGeneration,
    onDismiss: () -> Unit,
    onRestore: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Restore ${generation.count} logs?") },
        text = {
            Text(
                "Activity Logger verifies the entire backup before restoring it. Restore requires an empty local journal."
            )
        },
        confirmButton = { TextButton(onClick = onRestore) { Text("Verify and restore") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun FolderPicker(
    choices: List<RemoteBackupFile>,
    onDismiss: () -> Unit,
    onChoose: (folderId: String?, newName: String?) -> Unit,
) {
    var link by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    val id = driveFolderId(link)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Backup folder") },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    "Choose a Drive folder available to Activity Logger, or create a folder in My Drive."
                )
                TextButton(onClick = { onChoose(null, null) }) {
                    Text("Use the default backup folder")
                }
                choices.forEach { folder ->
                    TextButton(onClick = { onChoose(folder.id, null) }) { Text(folder.name) }
                }
                OutlinedTextField(
                    link,
                    { link = it },
                    label = { Text("Folder link or ID") },
                    singleLine = true,
                )
                TextButton(enabled = id != null, onClick = { onChoose(id, null) }) {
                    Text("Use this folder")
                }
                OutlinedTextField(
                    name,
                    { name = it.take(120) },
                    label = { Text("New folder name") },
                    singleLine = true,
                )
                TextButton(enabled = name.isNotBlank(), onClick = { onChoose(null, name.trim()) }) {
                    Text("Create and use folder")
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

internal fun driveFolderId(input: String): String? {
    val value = input.trim()
    if (BackupArchive.remoteId.matches(value)) return value
    val uri = Uri.parse(value)
    if (uri.scheme != "https" || uri.host != "drive.google.com" || uri.userInfo != null) return null
    val segments = uri.pathSegments
    val folderIndex = segments.indexOf("folders")
    val folder =
        if (folderIndex >= 0) segments.getOrNull(folderIndex + 1)
        else if (uri.path == "/open") uri.getQueryParameter("id") else null
    return folder?.takeIf(BackupArchive.remoteId::matches)
}
