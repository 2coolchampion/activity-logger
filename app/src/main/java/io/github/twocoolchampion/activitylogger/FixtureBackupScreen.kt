package io.github.twocoolchampion.activitylogger

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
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
import java.io.File
import java.text.DateFormat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun FixtureBackupScreen(
    history: VoiceHistory,
    loadGenerations: () -> List<BackupGeneration>,
    inspectRecovery: ((BackupGeneration) -> List<RecoveredDriveEntry>)?,
    restore: ((BackupGeneration, (() -> Unit) -> Unit) -> Unit)?,
    backUp: (() -> BackupCommit)?,
    onBack: () -> Unit,
    onCopy: (String) -> Unit,
    playingPath: String?,
    stopPlayback: () -> Unit,
    onPlay: (File) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val date = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }
    var working by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf(false) }
    var generations by remember { mutableStateOf<List<BackupGeneration>?>(null) }
    var inspected by remember { mutableStateOf<List<RecoveredDriveEntry>?>(null) }
    var selection by remember { mutableStateOf<BackupGeneration?>(null) }
    var blocked by remember { mutableStateOf<RestoreEligibility?>(null) }

    fun <T> runOnIo(action: suspend () -> T, complete: (T) -> Unit) {
        scope.launch {
            working = true
            message = null
            error = false
            try {
                complete(withContext(Dispatchers.IO) { action() })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: RestoreBlockedException) {
                blocked = failure.eligibility
            } catch (failure: Exception) {
                error = true
                message = failure.message ?: "The fixture backup could not be restored."
            } finally {
                working = false
            }
        }
    }

    BackHandler { if (!working) onBack() }
    Scaffold { insets ->
        Column(
            Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                JournalBackButton(enabled = !working, onClick = onBack)
                Text("Backup and restore", style = MaterialTheme.typography.headlineSmall)
            }
            Text("Fixture Drive storage · offline")
            if (backUp != null) OutlinedButton(enabled = !working, onClick = {
                stopPlayback()
                runOnIo({
                    backUp()
                    loadGenerations()
                }) {
                    generations = it
                    inspected = null
                    message = "Fixture backup verified."
                }
            }) {
                Text("Back up now")
            }
            OutlinedButton(enabled = !working, onClick = {
                stopPlayback()
                runOnIo(loadGenerations) {
                    generations = it
                    inspected = null
                }
            }) {
                Text("List fixture backups")
            }
            if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
            message?.let {
                Text(it, color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
            }
            generations?.takeIf { inspected == null }?.let { available ->
                BackupGenerationList(available, working, date) { generation ->
                    if (inspectRecovery != null) {
                        stopPlayback()
                        runOnIo({ inspectRecovery(generation) }) { inspected = it }
                    } else {
                        runOnIo({ history.restoreEligibility().requireEmpty() }) { selection = generation }
                    }
                }
            }
            inspected?.let { DriveRecoveryEntries(it, onCopy, playingPath, onPlay) }
        }
    }
    selection?.let { generation ->
        ConfirmBackupRestore(generation, onDismiss = { selection = null }) {
            selection = null
            runOnIo({
                val operation = currentCoroutineContext()
                checkNotNull(restore)(generation) { activate ->
                    operation.ensureActive()
                    activate()
                }
            }) { message = "Restored and verified ${generation.count} logs." }
        }
    }
    blocked?.let { eligibility ->
        AlertDialog(
            onDismissRequest = { blocked = null },
            title = { Text("Local journal blocks restore") },
            text = { Text(eligibility.reasons.joinToString("\n")) },
            confirmButton = { TextButton(onClick = { blocked = null }) { Text("Close") } },
        )
    }
}
