package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun MigrationPreviewPanel(journal: MigrationFixtureJournal) {
    val scope = rememberCoroutineScope()
    var preparing by remember { mutableStateOf(false) }
    var showDetails by remember { mutableStateOf(false) }
    val preview = journal.preview
    val failure = journal.verificationFailure

    fun verify(useModifiedCopy: Boolean = false) {
        scope.launch {
            preparing = true
            try {
                val (checkpoint, verified) = withContext(Dispatchers.IO) {
                    val captured = if (useModifiedCopy) checkNotNull(journal.checkpoint)
                        else journal.history.textMigrationCheckpoint()
                    captured to if (useModifiedCopy) captured.preview { it.dropLast(1) } else captured.preview()
                }
                journal.checkpoint = checkpoint
                journal.preview = verified
                journal.verificationFailure = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                showDetails = false
                journal.preview = null
                journal.verificationFailure = failure.message ?: "The fixture preview could not be verified."
            } finally {
                preparing = false
            }
        }
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        Text(journal.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 8.dp))
        if (preparing) Text("Verifying fixture checkpoint…", style = MaterialTheme.typography.bodySmall)
        if (failure != null) {
            Text("Verification failed. $failure", style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error)
        }
        if (preview != null) {
            Text("Verified checkpoint ${preview.checkpointId.take(12)} · ${preview.notes.size} saved notes",
                style = MaterialTheme.typography.bodySmall)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (preview == null && failure == null) {
                TextButton(enabled = !preparing, onClick = { verify() }) { Text("Preview saved text") }
            } else {
                if (preview != null) TextButton(enabled = !preparing, onClick = { showDetails = true }) { Text("View preview") }
                TextButton(enabled = !preparing, onClick = { verify() }) { Text("Fresh preview") }
                TextButton(enabled = !preparing, onClick = journal::discardPreview) { Text("Discard preview") }
            }
        }
        if (journal.staging) MigrationUploadPanel(journal)
        HorizontalDivider()
    }

    if (showDetails && preview != null) {
        AlertDialog(
            onDismissRequest = { showDetails = false },
            title = { Text("Verified text preview") },
            text = {
                SelectionContainer {
                    Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Checkpoint ${preview.checkpointId}", style = MaterialTheme.typography.bodySmall)
                        if (preview.notes.isEmpty()) Text("No saved text at this checkpoint.")
                        for ((log, changes) in preview.notes) {
                            HorizontalDivider()
                            Text(log.id, style = MaterialTheme.typography.titleSmall)
                            Text(log.text.ifEmpty { "Cleared saved note" })
                            val updateLabel = if (log.legacyUpdatedAt) "Legacy save time" else "Last edit"
                            Text("Created ${log.startedAtMillis} ms · $updateLabel ${log.updatedAtMillis} ms")
                            Text("Captured in ${log.zoneId}")
                            val styles = NoteFormatting.decode(log.formatJson, log.text)
                            if (styles.isNotEmpty()) Text(styles.joinToString { "${it.style.label} [${it.start}, ${it.end})" } + " · UTF-16")
                            val groups = changes.map(NoteChange::groupId).distinct().size
                            Text("${changes.size} history entries · $groups replay groups")
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { showDetails = false }) { Text("Close preview details") } },
            dismissButton = {
                if (preview.notes.isNotEmpty()) TextButton(enabled = !preparing, onClick = { verify(useModifiedCopy = true) }) {
                    Text("Test missing note")
                }
            },
        )
    }
}
