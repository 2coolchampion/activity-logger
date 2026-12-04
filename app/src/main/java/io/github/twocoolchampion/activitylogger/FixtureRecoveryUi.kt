package io.github.twocoolchampion.activitylogger

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun FixtureRecoveryJoin(journal: MigrationFixtureJournal, onBack: () -> Unit) {
    var origin by remember { mutableStateOf("") }
    var credential by remember { mutableStateOf("") }
    var working by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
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
                val selected = checkNotNull(connection)
                working = true
                failure = null
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) { journal.joinRecoveryFixture(selected) }
                        journal.finishRecoveryJoin()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (error: Exception) {
                        failure = error.message ?: "The fixture checkpoint could not be verified."
                    } finally {
                        working = false
                    }
                }
            }) { Text(if (working) "Verifying accepted checkpoint…" else "Join fixture journal") }
            failure?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
internal fun DriveRecoveryEntries(
    entries: List<RecoveredDriveEntry>,
    onCopy: (String) -> Unit,
    onOpen: (String) -> Unit,
    onPlay: (VoiceLog, File) -> Unit,
) {
    val date = remember { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM) }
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
                    Text("Current text: ${checkNotNull(entry.accepted).text.ifEmpty { "Cleared saved note" }}")
                    TextButton(onClick = { onOpen(original.id) }) { Text("Open current note") }
                } else if (original.text.isNotBlank()) {
                    TextButton(onClick = { onCopy(original.text) }) { Text("Copy recovered text to a new note") }
                }
            }
            is VoiceLog -> {
                Text(durationLabel(original.durationMillis))
                TextButton(onClick = { onPlay(original, checkNotNull(entry.audio)) }) { Text("Play backup recording") }
            }
        }
    }
}
