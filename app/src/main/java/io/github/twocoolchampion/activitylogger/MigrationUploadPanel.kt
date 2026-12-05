package io.github.twocoolchampion.activitylogger

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp

@Composable
internal fun MigrationUploadPanel(journal: MigrationFixtureJournal) {
    var connect by remember { mutableStateOf(false) }
    var confirmation by remember { mutableStateOf<MigrationStageCheckpoint?>(null) }
    var stopConfirmation by remember { mutableStateOf<MigrationStageStop?>(null) }
    val status = journal.uploadStatus
    val activation = status?.activation
    val pending = status?.pending == true
    val verified = status?.verified
    val stopping = status?.stopping
    val canRun = !journal.uploading && !journal.controllingUpload
    when {
        stopping == MigrationStageStop.DEVICE_REMOVED -> Text(
            "Cloud access was removed. Notes stay on this device.", style = MaterialTheme.typography.bodySmall,
        )
        stopping == MigrationStageStop.ROLLBACK_PENDING || stopping == MigrationStageStop.CANCEL_PENDING -> {
            val rollback = stopping == MigrationStageStop.ROLLBACK_PENDING
            Text(if (rollback) "Rollback pending · saved on this device"
                else "Cancellation pending · saved on this device", style = MaterialTheme.typography.bodySmall)
            TextButton(enabled = canRun, onClick = journal::resumeSync) {
                Text(if (rollback) "Check rollback" else "Check cancellation")
            }
        }
        stopping == MigrationStageStop.ROLLED_BACK -> Text(
            "Returned to local use", style = MaterialTheme.typography.bodySmall,
        )
        activation != null -> {
            val active = activation.cursor != null
            Text(when {
                !active -> "Activation pending · saved on this device"
                pending -> "Sync active · saves pending"
                else -> "Sync active"
            }, style = MaterialTheme.typography.bodySmall)
            if (pending || !active) TextButton(enabled = canRun, onClick = journal::resumeSync) {
                Text(if (active) "Resume sync" else "Check activation")
            }
            if (active) TextButton(enabled = !journal.controllingUpload, onClick = {
                stopConfirmation = MigrationStageStop.ROLLBACK_PENDING
            }) { Text("Return to local use") }
        }
        status == null || stopping == MigrationStageStop.CANCELLED -> {
            if (stopping == MigrationStageStop.CANCELLED) Text(
                "Private upload cancelled", style = MaterialTheme.typography.bodySmall,
            )
            if (journal.uploading) Text("Contacting the migration fixture…", style = MaterialTheme.typography.bodySmall)
            TextButton(enabled = canRun && journal.preview != null, onClick = { connect = true }) {
                Text("Start private upload")
            }
        }
        else -> {
            Text(
                when {
                    stopping == MigrationStageStop.PAUSED -> "Private upload paused · saved on this device"
                    journal.uploading -> "Contacting the migration fixture…"
                    verified != null -> "Verified private stage · checkpoint ${verified.manifest.take(12)}"
                    pending -> "Private upload pending · ${status.batches} batches confirmed"
                    else -> "Private upload ready to verify · ${status.batches} batches confirmed"
                },
                style = MaterialTheme.typography.bodySmall,
            )
            TextButton(enabled = canRun, onClick = { journal.upload() }) {
                Text(if (verified == null || stopping == MigrationStageStop.PAUSED) "Resume private upload" else "Verify private stage")
            }
            if (verified != null && stopping == null) TextButton(enabled = canRun, onClick = { confirmation = verified }) {
                Text("Activate sync")
            }
            if (stopping != MigrationStageStop.PAUSED) TextButton(enabled = !journal.controllingUpload,
                onClick = journal::pauseUpload) { Text("Pause private upload") }
            TextButton(enabled = !journal.controllingUpload, onClick = {
                stopConfirmation = MigrationStageStop.CANCEL_PENDING
            }) { Text("Cancel private upload") }
        }
    }
    journal.uploadFailure?.let {
        val message = if (activation == null) "Private upload stopped." else "Sync stopped."
        Text("$message $it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
    confirmation?.let { checkpoint ->
        AlertDialog(
            onDismissRequest = { confirmation = null },
            title = { Text("Activate sync?") },
            text = { Text(
                "Activate verified checkpoint ${checkpoint.manifest.take(12)} and stop agent reads and publication of legacy selected copies. " +
                    "Your saved notes stay available on this device.",
            ) },
            confirmButton = {
                TextButton(enabled = canRun && stopping == null && checkpoint == verified, onClick = {
                    confirmation = null
                    journal.activate(checkpoint)
                }) { Text("Activate verified stage") }
            },
            dismissButton = { TextButton(onClick = { confirmation = null }) { Text("Cancel") } },
        )
    }
    stopConfirmation?.let { action ->
        val rollback = action == MigrationStageStop.ROLLBACK_PENDING
        AlertDialog(
            onDismissRequest = { stopConfirmation = null },
            title = { Text(if (rollback) "Return to local use?" else "Cancel private upload?") },
            text = { Text(if (rollback) {
                "Pause cloud access, check pending saves, and keep working on this device. The cloud copy is kept for separate disposal."
            } else {
                "Remove this private stage from the fixture. Your saved notes stay on this device."
            }) },
            confirmButton = {
                TextButton(enabled = !journal.controllingUpload, onClick = {
                    stopConfirmation = null
                    journal.requestUploadStop(action)
                }) { Text(if (rollback) "Confirm return to local use" else "Confirm cancellation") }
            },
            dismissButton = { TextButton(onClick = { stopConfirmation = null }) { Text("Keep current setup") } },
        )
    }
    if (status?.hasRecoveredEdits == true) {
        MigrationRecoveryButton(journal::recoveredEdits)
    }
    if (connect) {
        var origin by remember { mutableStateOf("") }
        var key by remember { mutableStateOf("") }
        val connection = FixtureConnection.parse(origin, key)
        AlertDialog(
            onDismissRequest = { connect = false },
            title = { Text("Connect private staging fixture") },
            text = {
                Column {
                    OutlinedTextField(origin, { origin = it }, singleLine = true, label = { Text("Fixture HTTPS origin") })
                    OutlinedTextField(key, { key = it }, singleLine = true, label = { Text("Staging fixture key") },
                        visualTransformation = PasswordVisualTransformation())
                }
            },
            confirmButton = {
                TextButton(enabled = connection != null, onClick = {
                    connect = false
                    journal.upload(checkNotNull(connection))
                }) { Text("Upload verified text") }
            },
            dismissButton = { TextButton(onClick = { connect = false }) { Text("Cancel") } },
        )
    }
}

@Composable
internal fun MigrationRecoveryButton(readEdits: suspend () -> List<String>) {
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
                Text("These saves are available here after the cloud accepted a different version or deleted the note.")
                LazyColumn(Modifier.heightIn(max = 280.dp)) {
                    items(edits) { text ->
                        Text(text)
                        TextButton(onClick = {
                            context.getSystemService(ClipboardManager::class.java)
                                .setPrimaryClip(ClipData.newPlainText("Unsynced edit", text))
                        }) { Text("Copy unsynced text") }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { showRecovery = false }) { Text("Close") } },
    )
}
