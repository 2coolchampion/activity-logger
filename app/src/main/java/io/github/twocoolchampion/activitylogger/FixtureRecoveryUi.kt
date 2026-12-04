package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun FixtureRecoveryJoin(journal: MigrationFixtureJournal, onBack: () -> Unit) {
    var origin by remember { mutableStateOf("") }
    var credential by remember { mutableStateOf("") }
    val working = journal.joiningRecovery
    val connection = FixtureConnection.parse(origin, credential)
    Scaffold { insets ->
        Column(Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row {
                JournalBackButton(enabled = !working, onClick = onBack)
                Text("Join activated fixture", style = MaterialTheme.typography.headlineSmall)
            }
            OutlinedTextField(origin, { origin = it }, label = { Text("Fixture origin") },
                singleLine = true, enabled = !working)
            OutlinedTextField(credential, { credential = it }, label = { Text("Fixture read key") },
                visualTransformation = PasswordVisualTransformation(), singleLine = true, enabled = !working)
            OutlinedButton(enabled = connection != null && !working, onClick = {
                journal.joinRecoveryFixture(checkNotNull(connection))
            }) { Text(if (working) "Verifying accepted checkpoint…" else "Join fixture journal") }
            journal.recoveryJoinFailure?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
internal fun DriveRecoveryEntries(
    entries: List<RecoveredDriveEntry>,
    onCopy: (String) -> Unit,
    playingPath: String?,
    onPlay: (File) -> Unit,
) {
    val date = remember { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM) }
    var acceptedDetail by remember(entries) { mutableStateOf<TextLog?>(null) }
    Text("Verified backup recovery", style = MaterialTheme.typography.titleLarge)
    if (entries.isEmpty()) Text("This backup contains no saved entries.")
    for (entry in entries) {
        val original = entry.original
        val zone = ZoneId.of(original.zoneId)
        fun capturedAt(time: Long) = date.format(Instant.ofEpochMilli(time).atZone(zone))
        HorizontalDivider()
        Text(when (entry.state) {
            RecoveryDisposition.ACCEPTED -> "Current synced note"
            RecoveryDisposition.RETIRED -> "Deleted from synced journal"
            RecoveryDisposition.UNVERIFIED -> "Backup-only note · unverified ID"
            RecoveryDisposition.RECORDING -> "Recording from backup"
        }, style = MaterialTheme.typography.titleMedium)
        Text("Captured ${capturedAt(original.startedAtMillis)} · ${original.zoneId}")
        when (original) {
            is TextLog -> {
                Text(original.text.ifEmpty { "Cleared saved note" }, modifier = Modifier.fillMaxWidth())
                val update = if (original.legacyUpdatedAt) "Legacy save" else "Last edit"
                Text("$update ${capturedAt(original.updatedAtMillis)}")
                if (entry.state == RecoveryDisposition.ACCEPTED) {
                    TextButton(onClick = { acceptedDetail = checkNotNull(entry.accepted) }) {
                        Text("View accepted note")
                    }
                } else if (original.text.isNotBlank()) {
                    TextButton(onClick = { onCopy(original.text) }) {
                        Text(if (entry.state == RecoveryDisposition.RETIRED) "Copy deleted note to a new note"
                        else "Copy backup-only text to a new note")
                    }
                }
            }
            is VoiceLog -> {
                Text(durationLabel(original.durationMillis))
                val audio = checkNotNull(entry.audio)
                TextButton(onClick = { onPlay(audio) }) {
                    Text(if (playingPath == audio.absolutePath) "Pause backup recording" else "Play backup recording")
                }
            }
        }
    }
    acceptedDetail?.let { note ->
        AlertDialog(
            onDismissRequest = { acceptedDetail = null },
            title = { Text("Accepted note at the joined checkpoint") },
            text = {
                Column(Modifier.heightIn(max = 400.dp).verticalScroll(rememberScrollState())) {
                    Text(note.text.ifEmpty { "Cleared saved note" })
                    val edited = Instant.ofEpochMilli(note.updatedAtMillis).atZone(ZoneId.of(note.zoneId))
                    Text("${if (note.legacyUpdatedAt) "Legacy save" else "Last edit"} ${date.format(edited)}")
                }
            },
            confirmButton = { TextButton(onClick = { acceptedDetail = null }) { Text("Close accepted note") } },
        )
    }
}
