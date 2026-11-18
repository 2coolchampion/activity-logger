package io.github.twocoolchampion.activitylogger

import android.app.Activity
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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun BackupScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state = remember(context) { DriveBackupState(context.applicationContext) }
    val repository = remember(context) { VoiceHistory.get(context) }
    var status by remember(context) { mutableStateOf(state.snapshot(null)) }
    var working by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf(false) }
    var generations by remember { mutableStateOf<List<BackupGeneration>?>(null) }
    var selection by remember { mutableStateOf<BackupGeneration?>(null) }
    val date = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }

    LaunchedEffect(context) {
        while (true) {
            status = withContext(Dispatchers.IO) {
                state.snapshot(runCatching(repository::backupEntries).getOrNull())
            }
            delay(1_250)
        }
    }

    fun runOnIo(action: () -> Unit) {
        scope.launch {
            working = true
            message = null
            error = false
            try {
                withContext(Dispatchers.IO) { action() }
                status = withContext(Dispatchers.IO) {
                    state.snapshot(runCatching(repository::backupEntries).getOrNull())
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = true
                message = DriveBackup.errorMessage(failure)
            } finally {
                working = false
            }
        }
    }

    fun authorizationComplete(result: AuthorizationResult) {
        runOnIo { DriveBackup.connect(context.applicationContext, result) }
    }

    val authorizationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            working = false
            message = "Google Drive was not connected."
        } else {
            val authorization = runCatching {
                Identity.getAuthorizationClient(context).getAuthorizationResultFromIntent(result.data!!)
            }.getOrNull()
            if (authorization == null) {
                working = false
                error = true
                message = "Google Drive authorization failed. Check your Google account and app setup."
            } else {
                authorizationComplete(authorization)
            }
        }
    }

    fun authorize() {
        working = true
        error = false
        message = null
        Identity.getAuthorizationClient(context).authorize(DriveBackup.authorizationRequest(state.email))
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
                message = "Could not connect Google Drive. Check Play Services, your Google account, and this build's Android OAuth registration."
            }
    }

    Scaffold { insets ->
        Column(
            modifier = Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Backup and restore", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
                TextButton(onClick = onBack, enabled = !working) { Text("Done") }
            }

            val account = status.accountName
            if (account == null) {
                Text("Connect Google Drive to back up logs or restore a previous backup.")
                Text("Activity Logger uses a dedicated folder and can access the files it creates there.")
                Button(onClick = ::authorize, enabled = !working) { Text("Connect Google Drive") }
            } else {
                Text("Connected to $account")
                val last = status.lastBackupMillis
                Text(if (last > 0) "Last verified backup: ${date.format(Date(last))}" else "No verified backup on this device yet.")
                status.pendingCount?.let { pending -> Text("$pending local changes awaiting backup.") }
                if (status.status.isNotBlank()) Text(status.status)

                Button(enabled = !working, onClick = {
                    val online = DriveBackup.isUnmetered(context)
                    state.updateStatus(if (online) "Backup queued." else "Waiting for an unmetered connection.")
                    status = state.snapshot(null)
                    DriveBackup.requestSoon(context, forceVerify = true)
                }) { Text("Back up now") }

                Text("Automatic and manual backups wait for an unmetered connection.")
                OutlinedButton(enabled = !working, onClick = {
                    runOnIo {
                        val available = DriveBackup.engine(context, state).generations()
                        scope.launch { generations = available }
                    }
                }) { Text("Restore from Google Drive") }

                val listed = generations
                if (listed != null) {
                    HorizontalDivider()
                    Text("Backup generations", style = MaterialTheme.typography.titleMedium)
                    if (listed.isEmpty()) Text("No backup generations were found.")
                    listed.forEach { generation ->
                        OutlinedButton(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !working,
                            onClick = { selection = generation },
                        ) { Text("${date.format(Date(generation.date))} · ${generation.count} logs") }
                    }
                }

                TextButton(enabled = !working, onClick = ::authorize) { Text("Reconnect Google Drive") }
                TextButton(enabled = !working, onClick = {
                    DriveBackup.disconnect(context)
                    status = state.snapshot(null)
                    generations = null
                    message = null
                }) { Text("Disconnect") }
            }
            if (working) Text("Working…")
            message?.let { Text(it, color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface) }
            Text("Deleting a local log does not remove it from earlier Drive backups.")
        }
    }

    selection?.let { chosen ->
        AlertDialog(
            onDismissRequest = { selection = null },
            title = { Text("Restore ${chosen.count} logs?") },
            text = { Text("Activity Logger verifies the entire backup before restoring it. Restore requires an empty local journal.") },
            confirmButton = {
                TextButton(onClick = {
                    selection = null
                    runOnIo {
                        check(repository.backupEntries().isEmpty()) {
                            "Restore requires an empty journal. Your local logs were kept."
                        }
                        val accountId = state.accountId
                        DriveBackup.engine(context, state).restore(chosen) { logs, audio ->
                            synchronized(DriveBackup.lock) {
                                check(state.accountId == accountId) { "The linked Google Drive account changed." }
                                repository.restoreBackup(logs, audio)
                                state.complete(BackupCommit(chosen.id, chosen.date), DriveBackupState.fingerprints(logs))
                            }
                        }
                        scope.launch { message = "Restored and verified ${chosen.count} logs." }
                    }
                }) { Text("Verify and restore") }
            },
            dismissButton = { TextButton(onClick = { selection = null }) { Text("Cancel") } },
        )
    }
}
