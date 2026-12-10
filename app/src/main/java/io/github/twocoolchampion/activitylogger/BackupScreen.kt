package io.github.twocoolchampion.activitylogger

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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.text.DateFormat
import java.util.Date

internal sealed interface BackupRestoreReview {
    data class Confirm(val generation: BackupGeneration) : BackupRestoreReview

    data class Blocked(val eligibility: RestoreEligibility) : BackupRestoreReview
}

internal data class BackupScreenState(
    val status: DriveBackupStatus,
    val connection: BackupConnection,
    val working: Boolean,
    val workingMessage: String,
    val message: String?,
    val error: Boolean,
    val generations: List<BackupGeneration>?,
    val restoreReview: BackupRestoreReview?,
    val failedRemoval: FailedRestoreRecording?,
    val confirmMetered: Boolean,
    val switchAccount: Boolean,
    val folders: List<RemoteBackupFile>?,
)

internal sealed interface BackupScreenEvent {
    data object Back : BackupScreenEvent

    data object Authorize : BackupScreenEvent

    data object ListFolders : BackupScreenEvent

    data object DismissFolders : BackupScreenEvent

    data class ChooseFolder(val folderId: String?, val newName: String?) : BackupScreenEvent

    data object BackupNow : BackupScreenEvent

    data object DismissMetered : BackupScreenEvent

    data class ConfirmMetered(val allow: Boolean) : BackupScreenEvent

    data object CopyDiagnostics : BackupScreenEvent

    data object ListGenerations : BackupScreenEvent

    data class ReviewRestore(val generation: BackupGeneration) : BackupScreenEvent

    data object DismissRestoreReview : BackupScreenEvent

    data object ConfirmRestore : BackupScreenEvent

    data object SwitchAccount : BackupScreenEvent

    data object DismissAccountSwitch : BackupScreenEvent

    data object ChooseAccount : BackupScreenEvent

    data object Disconnect : BackupScreenEvent

    data class ReviewFailedRemoval(val recording: FailedRestoreRecording) : BackupScreenEvent

    data object DismissFailedRemoval : BackupScreenEvent

    data object ConfirmFailedRemoval : BackupScreenEvent
}

@Composable
internal fun BackupScreen(state: BackupScreenState, onEvent: (BackupScreenEvent) -> Unit) {
    val working = state.working
    val workingMessage = state.workingMessage
    val status = state.status
    val date = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }
    val screenScroll = rememberScrollState()

    LaunchedEffect(working, workingMessage) {
        if (working && workingMessage != "Working…") screenScroll.scrollTo(0)
    }

    Scaffold { insets ->
        Column(
            modifier =
                Modifier.fillMaxSize().padding(insets).verticalScroll(screenScroll).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                JournalBackButton(enabled = !working, onClick = { onEvent(BackupScreenEvent.Back) })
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
                Button(onClick = { onEvent(BackupScreenEvent.Authorize) }, enabled = !working) {
                    Text("Connect Google Drive")
                }
            } else {
                Text("Connected to $account")
                status.accountEmail?.takeIf { it != account }?.let { Text(it) }
                Text("Backup folder · ${status.folderName ?: "Activity Logger Backups"}")
                OutlinedButton(
                    enabled = !working,
                    onClick = { onEvent(BackupScreenEvent.ListFolders) },
                ) {
                    Text("Change backup folder")
                }
                val last = status.lastBackupMillis
                Text(
                    if (last > 0) "Last verified backup: ${date.format(Date(last))}"
                    else "No verified backup on this device yet."
                )
                val pending = status.pendingCount?.takeIf { it > 0 }
                if (pending != null) {
                    Text(
                        if (pending == 1) "1 local change awaiting backup."
                        else "$pending local changes awaiting backup."
                    )
                }
                val backupStatus =
                    status.status.takeUnless {
                        pending != null && it == "No local changes to back up."
                    }
                if (!backupStatus.isNullOrBlank()) Text(backupStatus)

                Button(enabled = !working, onClick = { onEvent(BackupScreenEvent.BackupNow) }) {
                    Text("Back up now")
                }

                Text(state.connection.description)
                Text("Automatic backups use an unmetered connection.")
                TextButton(
                    enabled = !working,
                    onClick = { onEvent(BackupScreenEvent.CopyDiagnostics) },
                ) {
                    Text("Copy backup diagnostics")
                }
                OutlinedButton(
                    enabled = !working,
                    onClick = { onEvent(BackupScreenEvent.ListGenerations) },
                ) {
                    Text("Restore from Google Drive")
                }

                state.generations?.let { available ->
                    BackupGenerationList(available, working, date) {
                        onEvent(BackupScreenEvent.ReviewRestore(it))
                    }
                }

                TextButton(enabled = !working, onClick = { onEvent(BackupScreenEvent.Authorize) }) {
                    Text("Reconnect Google Drive")
                }
                TextButton(
                    enabled = !working,
                    onClick = { onEvent(BackupScreenEvent.SwitchAccount) },
                ) {
                    Text("Switch Google account")
                }
                TextButton(
                    enabled = !working,
                    onClick = { onEvent(BackupScreenEvent.Disconnect) },
                ) {
                    Text("Disconnect")
                }
            }
            state.message?.let {
                Text(
                    it,
                    color =
                        if (state.error) MaterialTheme.colorScheme.error
                        else MaterialTheme.colorScheme.onSurface,
                )
            }
            Text("Deleting a local log does not remove it from earlier Drive backups.")
        }
    }

    if (state.confirmMetered) {
        AlertDialog(
            onDismissRequest = { onEvent(BackupScreenEvent.DismissMetered) },
            title = { Text("Back up on a metered connection?") },
            text = { Text("This backup may use mobile data, including for voice recordings.") },
            confirmButton = {
                TextButton(onClick = { onEvent(BackupScreenEvent.ConfirmMetered(true)) }) {
                    Text("Use this connection")
                }
            },
            dismissButton = {
                TextButton(onClick = { onEvent(BackupScreenEvent.ConfirmMetered(false)) }) {
                    Text("Wait for Wi-Fi")
                }
            },
        )
    }
    if (state.switchAccount) {
        AlertDialog(
            onDismissRequest = { onEvent(BackupScreenEvent.DismissAccountSwitch) },
            title = { Text("Switch Google account?") },
            text = {
                Text(
                    "Future backups of your local journal will go to the account you choose. Backups in your previous account will still be there."
                )
            },
            confirmButton = {
                TextButton(onClick = { onEvent(BackupScreenEvent.ChooseAccount) }) {
                    Text("Continue")
                }
            },
            dismissButton = {
                TextButton(onClick = { onEvent(BackupScreenEvent.DismissAccountSwitch) }) {
                    Text("Cancel")
                }
            },
        )
    }
    state.folders?.let { choices ->
        FolderPicker(choices, onDismiss = { onEvent(BackupScreenEvent.DismissFolders) }) {
            folderId,
            newName ->
            onEvent(BackupScreenEvent.ChooseFolder(folderId, newName))
        }
    }

    (state.restoreReview as? BackupRestoreReview.Confirm)?.let { review ->
        ConfirmBackupRestore(
            review.generation,
            onDismiss = { onEvent(BackupScreenEvent.DismissRestoreReview) },
            onRestore = { onEvent(BackupScreenEvent.ConfirmRestore) },
        )
    }

    if (state.failedRemoval == null)
        (state.restoreReview as? BackupRestoreReview.Blocked)?.eligibility?.let { blockers ->
            AlertDialog(
                onDismissRequest = { onEvent(BackupScreenEvent.DismissRestoreReview) },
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
                            TextButton(
                                onClick = {
                                    onEvent(BackupScreenEvent.ReviewFailedRemoval(recording))
                                }
                            ) {
                                Text(
                                    if (recording.hasRetainedData) "Delete failed recording"
                                    else "Remove empty entry"
                                )
                            }
                        }
                    }
                },
                confirmButton = {
                    TextButton(onClick = { onEvent(BackupScreenEvent.DismissRestoreReview) }) {
                        Text("Close")
                    }
                },
            )
        }

    state.failedRemoval?.let { recording ->
        AlertDialog(
            onDismissRequest = { onEvent(BackupScreenEvent.DismissFailedRemoval) },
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
                TextButton(onClick = { onEvent(BackupScreenEvent.ConfirmFailedRemoval) }) {
                    Text(if (recording.hasRetainedData) "Delete recording" else "Remove entry")
                }
            },
            dismissButton = {
                TextButton(onClick = { onEvent(BackupScreenEvent.DismissFailedRemoval) }) {
                    Text("Cancel")
                }
            },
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
