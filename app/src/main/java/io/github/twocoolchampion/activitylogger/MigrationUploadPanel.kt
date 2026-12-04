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
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
internal fun MigrationUploadPanel(journal: MigrationFixtureJournal) {
    var connect by remember { mutableStateOf(false) }
    var confirmation by remember { mutableStateOf<MigrationStageCheckpoint?>(null) }
    var showRecovery by remember { mutableStateOf(false) }
    val version by journal.history.feedVersion.collectAsStateWithLifecycle()
    LaunchedEffect(journal, version) { journal.refreshUploadStatus() }
    val status = journal.uploadStatus
    val activation = status?.activation
    val pending = status?.pending == true
    val verified = status?.verified
    when {
        activation != null -> {
            val active = activation.cursor != null
            Text(when {
                !active -> "Activation pending · saved on this device"
                pending -> "Sync active · saves pending"
                else -> "Sync active"
            }, style = MaterialTheme.typography.bodySmall)
            if (pending || !active) TextButton(enabled = !journal.uploading, onClick = journal::resumeSync) {
                Text(if (active) "Resume sync" else "Check activation")
            }
        }
        journal.uploading -> Text("Contacting the migration fixture…", style = MaterialTheme.typography.bodySmall)
        status == null -> TextButton(enabled = journal.preview != null, onClick = { connect = true }) {
            Text("Start private upload")
        }
        else -> {
            Text(
                when {
                    verified != null -> "Verified private stage · checkpoint ${verified.manifest.take(12)}"
                    pending -> "Private upload pending · ${status.batches} batches confirmed"
                    else -> "Private upload ready to verify · ${status.batches} batches confirmed"
                },
                style = MaterialTheme.typography.bodySmall,
            )
            TextButton(onClick = { journal.upload() }) {
                Text(if (verified == null) "Resume private upload" else "Verify private stage")
            }
            if (verified != null) TextButton(onClick = { confirmation = verified }) {
                Text("Activate sync")
            }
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
                TextButton(enabled = !journal.uploading && checkpoint == verified, onClick = {
                    confirmation = null
                    journal.activate(checkpoint)
                }) { Text("Activate verified stage") }
            },
            dismissButton = { TextButton(onClick = { confirmation = null }) { Text("Cancel") } },
        )
    }
    if (status?.hasRecoveredEdits == true) {
        TextButton(onClick = { showRecovery = true }) { Text("Recover unsynced text") }
    }
    if (showRecovery) {
        val context = LocalContext.current
        var edits by remember { mutableStateOf(emptyList<String>()) }
        LaunchedEffect(journal) { edits = journal.recoveredEdits() }
        AlertDialog(
            onDismissRequest = { showRecovery = false },
            title = { Text("Recover unsynced text") },
            text = {
                Column {
                    Text("These saves are available here after their note was deleted in sync.")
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
