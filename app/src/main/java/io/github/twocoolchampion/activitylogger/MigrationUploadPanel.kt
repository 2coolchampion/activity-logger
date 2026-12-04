package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Column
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
internal fun MigrationUploadPanel(journal: MigrationFixtureJournal) {
    var connect by remember { mutableStateOf(false) }
    val version by journal.history.feedVersion.collectAsStateWithLifecycle()
    LaunchedEffect(journal, version) { journal.refreshUploadStatus() }
    val status = journal.uploadStatus
    val manifest = status?.manifest
    when {
        journal.uploading -> Text("Uploading to the private stage…", style = MaterialTheme.typography.bodySmall)
        status == null -> TextButton(enabled = journal.preview != null, onClick = { connect = true }) {
            Text("Start private upload")
        }
        else -> {
            Text(
                when {
                    manifest != null -> "Verified private stage · checkpoint ${manifest.take(12)}"
                    status.pending -> "Private upload pending · ${status.batches} batches confirmed"
                    else -> "Private upload ready to verify · ${status.batches} batches confirmed"
                },
                style = MaterialTheme.typography.bodySmall,
            )
            TextButton(onClick = { journal.upload() }) {
                Text(if (manifest == null) "Resume private upload" else "Verify private stage")
            }
        }
    }
    journal.uploadFailure?.let {
        Text("Private upload stopped. $it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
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
